use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashSet, fs::File, io::Write, os::fd::AsRawFd, process::Stdio, time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

pub fn seal(bytes: &[u8]) -> Result<File> {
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

    Ok(program)
}

struct Session {
    child: Child,
    output: BufReader<ChildStdout>,
    sequence: u64,
}

impl Session {
    fn spawn(program: &File) -> Result<Self> {
        let mut child = Command::new(format!("/proc/self/fd/{}", program.as_raw_fd()))
            .env_clear()
            .current_dir("/")
            // Ctrl+C goes to the Host. The backend receives shutdown over stdin.
            .process_group(0)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let output = BufReader::new(child.stdout.take().unwrap());
        Ok(Self {
            child,
            output,
            sequence: 0,
        })
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.sequence += 1;
        let id = self.sequence;
        let line = format!(
            "{}\n",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        );
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(line.as_bytes())
            .await?;
        let mut frame = Vec::new();
        (&mut self.output)
            .take(crate::source::LIMIT as u64)
            .read_until(b'\n', &mut frame)
            .await?;
        ensure!(frame.last() == Some(&b'\n'), "incomplete frame");
        let mut response: Value = serde_json::from_slice(&frame)?;
        ensure!(
            response["id"] == id
                && response["jsonrpc"] == "2.0"
                && response.get("error").is_none()
                && response.get("method").is_none(),
            "rpc failed"
        );
        Ok(response.get_mut("result").context("missing result")?.take())
    }

    async fn shutdown(&mut self) -> Result<()> {
        ensure!(
            self.call("shutdown", json!({})).await?.is_null(),
            "invalid shutdown response"
        );
        self.child.wait().await?;
        Ok(())
    }
}

pub struct Process {
    program: File,
    initialize: Value,
    required: HashSet<String>,
    session: Option<Session>,
}

impl Process {
    pub fn new(
        bytes: &[u8],
        instance: &str,
        config: &serde_json::Map<String, Value>,
        required: HashSet<String>,
    ) -> Result<Self> {
        Ok(Self {
            program: seal(bytes)?,
            initialize: json!({"instance":instance,"config":config}),
            required,
            session: None,
        })
    }

    pub async fn query(&mut self, name: &str) -> Result<Value> {
        ensure!(self.required.contains(name), "unbound query");
        if let Some(session) = &mut self.session
            && session.child.try_wait()?.is_some()
        {
            self.session = None;
        }
        if self.session.is_none() {
            // Store the child before awaiting so a timeout can always reap it.
            let session = self.session.insert(Session::spawn(&self.program)?);
            let result = session.call("initialize", self.initialize.clone()).await?;
            let queries: Vec<String> = serde_json::from_value(result["queries"].clone())?;
            ensure!(
                queries.iter().all(|q| crate::valid(q))
                    && self.required.iter().all(|q| queries.contains(q)),
                "invalid or missing query"
            );
        }
        self.session
            .as_mut()
            .unwrap()
            .call("query", json!({"name":name}))
            .await
    }

    pub async fn stop(&mut self, graceful: bool) {
        if let Some(mut session) = self.session.take() {
            if graceful
                && matches!(
                    timeout(Duration::from_secs(1), session.shutdown()).await,
                    Ok(Ok(()))
                )
            {
                return;
            }
            let _ = session.child.start_kill();
            let _ = session.child.wait().await;
        }
    }
}
