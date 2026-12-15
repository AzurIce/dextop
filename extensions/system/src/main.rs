use axum::{Json, Router, routing::get};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    sync::{Arc, Mutex},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use sysinfo::{MINIMUM_CPU_UPDATE_INTERVAL, System};

struct Collector {
    system: System,
    previous: Option<(Instant, Value)>,
}

impl Collector {
    async fn new() -> Self {
        let mut system = System::new();
        system.refresh_cpu_usage();
        tokio::time::sleep(MINIMUM_CPU_UPDATE_INTERVAL).await;
        Self {
            system,
            previous: None,
        }
    }

    fn snapshot(&mut self) -> Value {
        if let Some((time, value)) = &self.previous
            && time.elapsed() < MINIMUM_CPU_UPDATE_INTERVAL
        {
            return value.clone();
        }
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        let value = json!({
            "sampled_at_ms": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis(),
            "host": System::host_name(),
            "cpu_percent": self.system.global_cpu_usage(),
            "memory_used_bytes": self.system.used_memory(),
            "memory_total_bytes": self.system.total_memory()
        });
        self.previous = Some((Instant::now(), value.clone()));
        value
    }

    fn rpc(&mut self, line: &str) -> Value {
        let Ok(request) = serde_json::from_str::<Value>(line) else {
            return json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}});
        };
        let id = &request["id"];
        if request["jsonrpc"] != "2.0" || !request["method"].is_string() || !id.is_u64() {
            return json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}});
        }
        if request["method"] != "snapshot" {
            return json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}});
        }
        json!({"jsonrpc":"2.0","id":id,"result":self.snapshot()})
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut collector = Collector::new().await;
    match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => {
            let mut out = io::stdout().lock();
            for line in io::stdin().lock().lines() {
                writeln!(out, "{}", collector.rpc(&line?))?;
                out.flush()?;
            }
            Ok(())
        }
        [flag, port] if flag == "--http" => {
            let port = port.parse::<u16>().map_err(io::Error::other)?;
            let shared = Arc::new(Mutex::new(collector));
            let app = Router::new().route(
                "/snapshot",
                get(move || async move { Json(shared.lock().unwrap().snapshot()) }),
            );
            axum::serve(
                tokio::net::TcpListener::bind(("127.0.0.1", port)).await?,
                app,
            )
            .await
        }
        _ => Err(io::Error::other("usage: system-collector [--http PORT]")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn process_returns_a_real_snapshot_after_warmup() {
        let start = Instant::now();
        let mut collector = Collector::new().await;
        let reply = collector.rpc(r#"{"jsonrpc":"2.0","id":9,"method":"snapshot"}"#);
        assert!(start.elapsed() >= MINIMUM_CPU_UPDATE_INTERVAL);
        assert_eq!(reply["id"], 9);
        let sample = &reply["result"];
        assert!(sample["sampled_at_ms"].as_u64().unwrap() > 0);
        assert!((0.0..=100.0).contains(&sample["cpu_percent"].as_f64().unwrap()));
        let total = sample["memory_total_bytes"].as_u64().unwrap();
        assert!(total > 0 && sample["memory_used_bytes"].as_u64().unwrap() <= total);
    }

    #[tokio::test]
    async fn invalid_rpc_does_not_sample() {
        let mut collector = Collector::new().await;
        assert_eq!(collector.rpc("{")["error"]["code"], -32700);
        let reply = collector.rpc(r#"{"jsonrpc":"2.0","id":42,"method":"unknown"}"#);
        assert_eq!(reply["error"]["code"], -32601);
        assert_eq!(reply["id"], 42);
        assert!(collector.previous.is_none());
    }
}
