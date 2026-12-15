use crate::process::Process;
use anyhow::{Result, ensure};
use reqwest::{Client, Url};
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
    },
}

pub const LIMIT: usize = 1024 * 1024;

impl Source {
    async fn fetch(&mut self, query: &str) -> Result<Value> {
        match self {
            Self::Process(process) => process.query(query).await,
            Self::Http { client, urls } => {
                let mut response = client.get(urls[query].clone()).send().await?;
                ensure!(response.status().is_success(), "upstream error");
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await? {
                    ensure!(bytes.len() + chunk.len() <= LIMIT, "response too large");
                    bytes.extend(chunk);
                }
                Ok(serde_json::from_slice(&bytes)?)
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
            && at.elapsed() < Duration::from_millis(900)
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
