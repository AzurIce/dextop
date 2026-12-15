mod package;
mod process;
mod source;
use anyhow::{Context, Result, ensure};
use axum::response::Html;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, header},
    routing::get,
};
use package::Package;
use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use source::{Instance, Source};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::Mutex;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(default)]
    trust: HashMap<String, Grant>,
    extensions: Vec<PathBuf>,
    instances: HashMap<String, Binding>,
    widgets: Vec<Widget>,
}
#[derive(Deserialize)]
struct Binding {
    extension: String,
    #[serde(flatten)]
    transport: Transport,
}
#[derive(Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase")]
enum Transport {
    Process {
        #[serde(default)]
        config: serde_json::Map<String, Value>,
    },
    Http {
        urls: HashMap<String, String>,
    },
}
#[derive(Deserialize)]
struct Widget {
    id: String,
    instance: String,
    widget: String,
    #[serde(default)]
    config: serde_json::Map<String, Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Grant {
    frontend: bool,
    process: bool,
}

#[derive(Default)]
struct Registry {
    instances: HashMap<String, Arc<Mutex<Instance>>>,
    closing: AtomicBool,
    allowed: HashMap<String, HashSet<String>>,
}

fn valid(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn load(config: Config) -> Result<(Router, Arc<Registry>)> {
    load_with_idle(config, Duration::from_secs(30))
}

fn load_with_idle(config: Config, idle: Duration) -> Result<(Router, Arc<Registry>)> {
    let mut app = Router::new();
    let mut extensions = HashMap::new();
    let mut elements = HashSet::new();
    for path in config.extensions {
        let pkg =
            Package::read(&path).with_context(|| format!("invalid package {}", path.display()))?;
        let ext = &pkg.manifest;
        let grant = config
            .trust
            .get(&pkg.digest)
            .filter(|g| g.frontend)
            .with_context(|| {
                format!("{} SHA-256 {} needs frontend approval", ext.id, pkg.digest)
            })?;
        ensure!(
            !extensions.contains_key(&ext.id),
            "duplicate extension {}",
            ext.id
        );
        for def in &ext.widgets {
            ensure!(
                elements.insert(def.element.clone()),
                "duplicate element {}",
                def.element
            );
        }
        let module = axum::body::Bytes::copy_from_slice(pkg.module());
        app = app.route(
            &format!("/modules/{}.js", ext.id),
            get((
                [
                    (header::CONTENT_TYPE, "text/javascript"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                module,
            )),
        );
        extensions.insert(ext.id.clone(), (grant, pkg));
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .build()?;
    let mut registry = Registry::default();
    let mut layout = vec![];
    let mut ids = HashSet::new();
    for w in config.widgets {
        ensure!(
            valid(&w.id) && ids.insert(w.id.clone()),
            "invalid or duplicate widget {}",
            w.id
        );
        let binding = config
            .instances
            .get(&w.instance)
            .context("unknown instance")?;
        let ext = &extensions
            .get(&binding.extension)
            .context("unknown extension")?
            .1
            .manifest;
        let def = ext
            .widgets
            .iter()
            .find(|d| d.id == w.widget)
            .context("unknown widget")?;
        if let Transport::Http { urls } = &binding.transport {
            ensure!(
                urls.contains_key(&def.query),
                "missing URL for {}",
                def.query
            );
        }
        registry
            .allowed
            .entry(w.instance.clone())
            .or_default()
            .insert(def.query.clone());
        layout.push(json!({
            "id":w.id,
            "module":format!("/modules/{}.js",ext.id),
            "element":def.element,
            "instance":w.instance,
            "query":def.query,
            "config":w.config
        }));
    }
    for (name, binding) in &config.instances {
        ensure!(valid(name), "invalid instance {name}");
        let (grant, pkg) = extensions
            .get(&binding.extension)
            .context("unknown extension")?;
        let source = match &binding.transport {
            Transport::Process { config } => {
                ensure!(
                    grant.process,
                    "{} SHA-256 {} needs process approval",
                    binding.extension,
                    pkg.digest
                );
                let required = registry.allowed.get(name).cloned().unwrap_or_default();
                Source::Process(Box::new(process::Process::new(
                    pkg.binary()?,
                    name,
                    config,
                    required,
                )?))
            }
            Transport::Http { urls } => {
                let mut parsed = HashMap::new();
                for (key, address) in urls {
                    let url = Url::parse(address)?;
                    ensure!(matches!(url.scheme(), "http" | "https"), "invalid scheme");
                    parsed.insert(key.clone(), url);
                }
                Source::Http {
                    client: client.clone(),
                    urls: parsed,
                }
            }
        };
        registry.instances.insert(
            name.clone(),
            Arc::new(Mutex::new(Instance::new(source, idle))),
        );
    }
    let registry = Arc::new(registry);
    let app = app
        .route("/", get(Html(include_str!("../web/index.html"))))
        .route(
            "/main.js",
            get((
                [(header::CONTENT_TYPE, "text/javascript")],
                include_str!("../web/main.js"),
            )),
        )
        .route(
            "/style.css",
            get((
                [(header::CONTENT_TYPE, "text/css")],
                include_str!("../web/style.css"),
            )),
        )
        .route("/api/widgets", get(Json(layout)))
        .route("/api/data/{instance}/{query}", get(data))
        .with_state(registry.clone());
    Ok((app, registry))
}

async fn data(
    State(registry): State<Arc<Registry>>,
    Path(key): Path<(String, String)>,
) -> (
    StatusCode,
    [(header::HeaderName, &'static str); 1],
    Json<Value>,
) {
    let headers = [(header::CACHE_CONTROL, "no-store")];
    if !registry
        .allowed
        .get(&key.0)
        .is_some_and(|queries| queries.contains(&key.1))
    {
        return (
            StatusCode::NOT_FOUND,
            headers,
            Json(json!({"error":"未知查询"})),
        );
    }
    // A disconnected HTTP client must not leave half a frame in the session.
    let result = tokio::spawn(async move {
        Instance::sample(&registry.instances[&key.0], &key.1, &registry.closing).await
    })
    .await
    .unwrap_or(Err("数据源不可用或响应无效"));
    match result {
        Ok(value) => (StatusCode::OK, headers, Json(value)),
        Err(message) => (
            StatusCode::BAD_GATEWAY,
            headers,
            Json(json!({"error":message})),
        ),
    }
}

impl Registry {
    async fn stop(&self) {
        self.closing.store(true, Ordering::Release);
        let mut tasks = tokio::task::JoinSet::new();
        for instance in self.instances.values() {
            let instance = Arc::clone(instance);
            tasks.spawn(async move { instance.lock().await.shutdown().await });
        }
        tasks.join_all().await;
    }
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).unwrap();
        tokio::select! { _=term.recv()=>{}, _=tokio::signal::ctrl_c()=>{} }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await.unwrap();
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let file = match args.as_slice() {
        [ext, cmd, dir, out] if ext == "ext" && cmd == "pack" => {
            return package::pack(dir.as_ref(), out.as_ref());
        }
        [ext, cmd, path] if ext == "ext" && cmd == "inspect" => {
            Package::read(path.as_ref())?.inspect();
            return Ok(());
        }
        [] => "dextop.toml",
        [path] if path.ends_with(".toml") => path,
        _ => anyhow::bail!(
            "usage: dextop [CONFIG.toml] | dextop ext pack DIR OUTPUT.dext | dextop ext inspect DIR_OR_FILE"
        ),
    };
    let (app, registry) = load(toml::from_str(&fs::read_to_string(file)?)?)?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 8080)).await?;
    println!("http://127.0.0.1:8080");
    let (stop, signal) = tokio::sync::oneshot::channel();
    let server = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = signal.await;
        })
        .into_future();
    tokio::pin!(server);
    tokio::select! {
        result = &mut server => {
            registry.stop().await;
            result?;
        }
        _ = shutdown() => {
            let _ = stop.send(());
            let drain = tokio::time::timeout(Duration::from_secs(5), server);
            let (_, result) = tokio::join!(registry.stop(), drain);
            if let Ok(result) = result {
                result?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
