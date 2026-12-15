use crate::process::Process;
use anyhow::{Result, ensure};
use reqwest::{
    Client, Url,
    header::{AUTHORIZATION, HeaderValue},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    sync::Mutex,
    task::AbortHandle,
    time::{sleep, timeout},
};

pub enum Source {
    Process(Box<Process>),
    Http {
        client: Client,
        urls: HashMap<String, Url>,
        authorization: Option<HeaderValue>,
        ttl: Duration,
    },
}

pub const LIMIT: usize = 1024 * 1024;

impl Source {
    pub fn http(
        client: Client,
        addresses: &HashMap<String, String>,
        token_env: Option<&str>,
        refresh_ms: Option<u32>,
    ) -> Result<Self> {
        let ttl = refresh_ms.unwrap_or(900);
        ensure!((900..=i32::MAX as u32).contains(&ttl), "invalid refresh_ms");
        let mut urls = HashMap::new();
        let mut origin = None;
        for (key, address) in addresses {
            let url = Url::parse(address)?;
            ensure!(
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none(),
                "invalid upstream URL"
            );
            if token_env.is_some() {
                ensure!(
                    url.scheme() == "https"
                        || matches!(url.host_str(), Some("127.0.0.1" | "[::1]")),
                    "bearer requires HTTPS or literal loopback"
                );
                ensure!(
                    origin.get_or_insert_with(|| url.origin()) == &url.origin(),
                    "bearer requires one origin"
                );
            }
            urls.insert(key.clone(), url);
        }
        let authorization = token_env
            .map(|name| -> Result<_> {
                ensure!(
                    !name.is_empty()
                        && !name.starts_with(|c: char| c.is_ascii_digit())
                        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                    "invalid bearer environment variable name"
                );
                let token = std::env::var(name)
                    .map_err(|_| anyhow::anyhow!("missing bearer credential"))?;
                ensure!(
                    !token.is_empty()
                        && token
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b)),
                    "invalid bearer credential"
                );
                let mut header = HeaderValue::from_str(&format!("Bearer {token}"))?;
                header.set_sensitive(true);
                Ok(header)
            })
            .transpose()?;
        Ok(Self::Http {
            client,
            urls,
            authorization,
            ttl: Duration::from_millis(ttl.into()),
        })
    }

    fn ttl(&self) -> Duration {
        match self {
            Self::Http { ttl, .. } => *ttl,
            Self::Process(_) => Duration::from_millis(900),
        }
    }

    async fn fetch(&mut self, query: &str) -> Result<Value> {
        match self {
            Self::Process(process) => process.query(query).await,
            Self::Http {
                client,
                urls,
                authorization,
                ..
            } => {
                let mut request = client.get(urls[query].clone());
                if let Some(value) = authorization {
                    request = request.header(AUTHORIZATION, value.clone());
                }
                let mut response = request.send().await?;
                ensure!(response.status().is_success(), "upstream error");
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await? {
                    ensure!(bytes.len() + chunk.len() <= LIMIT, "response too large");
                    bytes.extend(chunk);
                }
                let data: Value = serde_json::from_slice(&bytes)?;
                if let Some(value) = authorization {
                    // Reject even JSON-escaped credentials echoed by a misconfigured service.
                    let token = &value.to_str()?["Bearer ".len()..];
                    ensure!(
                        !data.to_string().contains(token),
                        "upstream echoed credential"
                    );
                }
                Ok(data)
            }
        }
    }
}

type Sample = Result<Value, &'static str>;
pub struct Instance {
    source: Source,
    cache: HashMap<String, (Instant, Sample)>,
    idle: Duration,
    timer: Option<AbortHandle>,
}

impl Instance {
    pub fn new(source: Source, idle: Duration) -> Self {
        Self {
            source,
            cache: HashMap::new(),
            idle,
            timer: None,
        }
    }

    pub async fn sample(instance: &Arc<Mutex<Self>>, query: &str, closing: &AtomicBool) -> Sample {
        let mut state = instance.lock().await;
        if closing.load(Ordering::Acquire) {
            return Err("宿主正在关闭");
        }
        if let Some((at, value)) = state.cache.get(query)
            && at.elapsed() < state.source.ttl()
        {
            return value.clone();
        }
        state.cancel_timer();
        let result = match timeout(Duration::from_secs(3), state.source.fetch(query)).await {
            Ok(Ok(data)) => Ok(data),
            Ok(Err(_)) => Err("数据源不可用或响应无效"),
            Err(_) => Err("采样超时"),
        };
        if let Source::Process(process) = &mut state.source {
            if result.is_err() {
                process.stop(false).await;
            } else {
                let idle = state.idle;
                let instance = Arc::clone(instance);
                state.timer = Some(
                    tokio::spawn(async move {
                        sleep(idle).await;
                        let mut state = instance.lock().await;
                        state.timer = None;
                        state.shutdown().await;
                    })
                    .abort_handle(),
                );
            }
        }
        state
            .cache
            .insert(query.into(), (Instant::now(), result.clone()));
        result
    }

    fn cancel_timer(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.abort();
        }
    }

    pub async fn shutdown(&mut self) {
        self.cancel_timer();
        if let Source::Process(process) = &mut self.source {
            process.stop(true).await;
            self.cache.clear();
        }
    }
}
