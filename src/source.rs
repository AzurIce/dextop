use anyhow::{Context, Result, ensure};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::File,
    io::Write,
    os::fd::AsRawFd,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

pub enum Source {
    Process {
        program: File,
        child: Option<Child>,
        sequence: u64,
    },
    Http {
        client: Client,
        urls: HashMap<String, Url>,
    },
}

const LIMIT: usize = 1024 * 1024;

async fn rpc(child: &mut Child, id: u64, query: &str) -> Result<Value> {
    let line = format!("{}\n", json!({"jsonrpc":"2.0","id":id,"method":query}));
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(line.as_bytes())
        .await?;
    let mut frame = Vec::new();
    BufReader::new(child.stdout.as_mut().unwrap().take(LIMIT as u64))
        .read_until(b'\n', &mut frame)
        .await?;
    ensure!(frame.last() == Some(&b'\n'), "incomplete frame");
    let response: Value = serde_json::from_slice(&frame)?;
    ensure!(
        response["id"] == id && response["jsonrpc"] == "2.0" && response.get("error").is_none(),
        "rpc failed"
    );
    response.get("result").cloned().context("missing result")
}

impl Source {
    pub fn process(bytes: &[u8]) -> Result<Self> {
        use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
        ensure!(
            bytes.starts_with(b"\x7fELF"),
            "expected a native Linux ELF executable"
        );
        let mut program = File::from(memfd_create(
            "dextop",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )?);
        program.write_all(bytes)?;
        fcntl_add_seals(
            &program,
            SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL,
        )?;
        Ok(Self::Process {
            program,
            child: None,
            sequence: 0,
        })
    }

    async fn fetch(&mut self, query: &str) -> Result<Value> {
        match self {
            Self::Process {
                program,
                child,
                sequence,
            } => {
                if child.is_none() {
                    *child = Some(
                        Command::new(format!("/proc/self/fd/{}", program.as_raw_fd()))
                            .env_clear()
                            .current_dir("/")
                            .kill_on_drop(true)
                            .stdin(Stdio::piped())
                            .stdout(Stdio::piped())
                            .spawn()?,
                    );
                }
                *sequence += 1;
                rpc(child.as_mut().unwrap(), *sequence, query).await
            }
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

    pub async fn stop(&mut self) {
        if let Self::Process { child, .. } = self
            && let Some(mut process) = child.take()
        {
            let _ = process.kill().await;
        }
    }
}

type Sample = Result<Value, &'static str>;
pub struct Instance {
    pub source: Source,
    pub cache: HashMap<String, (Instant, Sample)>,
}

impl Instance {
    pub async fn sample(&mut self, query: &str) -> Sample {
        if let Some((at, value)) = self.cache.get(query)
            && at.elapsed() < Duration::from_millis(900)
        {
            return value.clone();
        }
        let result = match timeout(Duration::from_secs(3), self.source.fetch(query)).await {
            Ok(Ok(data)) => Ok(data),
            Ok(Err(_)) => Err("数据源不可用或响应无效"),
            Err(_) => Err("采样超时"),
        };
        if result.is_err() {
            self.source.stop().await;
        }
        self.cache
            .insert(query.into(), (Instant::now(), result.clone()));
        result
    }
}
