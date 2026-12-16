mod access;
mod layout;
mod package;
mod process;
mod source;
use anyhow::{Context, Result, ensure};
use axum::body::Bytes;
use axum::extract::DefaultBodyLimit;
use axum::response::Html;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, header},
    routing::get,
};
use layout::{
    CardLayoutItem, CatalogItem, CatalogResponse, DeviceLayout, LayoutStore, ToolbarLayoutItem,
    sanitize_config, sanitize_title,
};
use package::{Package, Role, valid_span};
use reqwest::{Client, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use source::{Instance, Source};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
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
    access: access::Access,
    #[serde(default)]
    layout_file: Option<PathBuf>,
    #[serde(default)]
    trust: HashMap<String, Grant>,
    extensions: Vec<PathBuf>,
    instances: BTreeMap<String, Binding>,
    #[serde(default)]
    widgets: Vec<Widget>,
}
#[derive(Deserialize)]
struct Binding {
    extension: String,
    #[serde(default)]
    full_width: bool,
    #[serde(flatten)]
    transport: Transport,
}
#[derive(Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
enum Transport {
    Process {
        #[serde(default)]
        config: serde_json::Map<String, Value>,
    },
    Http {
        urls: HashMap<String, String>,
        bearer_token_env: Option<String>,
        refresh_ms: Option<u32>,
    },
}
#[derive(Deserialize)]
struct Widget {
    id: String,
    instance: String,
    widget: String,
    #[serde(default)]
    span: Option<u8>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    config: serde_json::Map<String, Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Grant {
    frontend: bool,
    process: bool,
}

struct Registry {
    instances: HashMap<String, Arc<Mutex<Instance>>>,
    closing: AtomicBool,
    allowed: HashMap<String, HashSet<String>>,
    layouts: LayoutStore,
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
        let module = Bytes::copy_from_slice(pkg.module());
        app = app.route(
            &format!("/modules/{}.js", ext.id),
            get(([(header::CONTENT_TYPE, "text/javascript")], module)),
        );
        extensions.insert(ext.id.clone(), (grant, pkg));
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .build()?;
    let mut allowed: HashMap<String, HashSet<String>> = HashMap::new();
    let mut catalog = Vec::new();
    for (name, binding) in &config.instances {
        ensure!(valid(name), "invalid instance {name}");
        let (_, pkg) = extensions
            .get(&binding.extension)
            .context("unknown extension")?;
        let ext = &pkg.manifest;
        let interval = match &binding.transport {
            Transport::Http { refresh_ms, .. } => refresh_ms.unwrap_or(1000),
            Transport::Process { .. } => 1000,
        };
        for def in &ext.widgets {
            if let Transport::Http { urls, .. } = &binding.transport
                && !urls.contains_key(&def.query)
            {
                continue;
            }
            allowed
                .entry(name.clone())
                .or_default()
                .insert(def.query.clone());
            let allowed_spans = def.resolved_allowed_spans();
            let mut default_span = def.resolved_default_span();
            if binding.full_width
                && def.role == Role::Card
                && let Some(spans) = &allowed_spans
            {
                default_span = Some(if spans.contains(&12) {
                    12
                } else {
                    *spans.last().unwrap_or(&12)
                });
            }
            catalog.push(CatalogItem {
                instance: name.clone(),
                extension: ext.id.clone(),
                widget: def.id.clone(),
                element: def.element.clone(),
                module: format!("/modules/{}.js", ext.id),
                query: def.query.clone(),
                refresh_ms: interval,
                full_width: binding.full_width,
                title: def.title.clone().unwrap_or_else(|| def.id.clone()),
                description: def.description.clone().unwrap_or_default(),
                role: def.role,
                default_span,
                allowed_spans,
                config_schema: def.config.clone(),
            });
        }
    }

    let mut legacy_widgets = vec![];
    let mut seed_device = DeviceLayout::default();
    if config.widgets.is_empty() {
        let mut ids = HashSet::new();
        for item in &catalog {
            let base = format!("{}-{}", item.instance, item.widget);
            let mut id = base.clone();
            let mut n = 2usize;
            while !ids.insert(id.clone()) {
                id = format!("{base}-{n}");
                n += 1;
            }
            match item.role {
                Role::Toolbar => seed_device.toolbars.push(ToolbarLayoutItem {
                    id: id.clone(),
                    instance: item.instance.clone(),
                    widget: item.widget.clone(),
                    config: BTreeMap::new(),
                }),
                Role::Card => seed_device.cards.push(CardLayoutItem {
                    id: id.clone(),
                    instance: item.instance.clone(),
                    widget: item.widget.clone(),
                    span: item.default_span.unwrap_or(12),
                    title: String::new(),
                    config: BTreeMap::new(),
                }),
            }
            let mut entry = serde_json::Map::from_iter([
                ("id".into(), json!(id)),
                ("extension".into(), json!(item.extension)),
                ("module".into(), json!(item.module)),
                ("element".into(), json!(item.element)),
                ("instance".into(), json!(item.instance)),
                ("query".into(), json!(item.query)),
                ("config".into(), json!({})),
                ("refresh_ms".into(), json!(item.refresh_ms)),
                ("full_width".into(), json!(item.full_width)),
                ("role".into(), json!(item.role)),
            ]);
            if let Some(span) = item.default_span {
                entry.insert("default_span".into(), json!(span));
            }
            if let Some(spans) = &item.allowed_spans {
                entry.insert("allowed_spans".into(), json!(spans));
            }
            legacy_widgets.push(Value::Object(entry));
        }
    } else {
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
            let mut interval = 1000;
            if let Transport::Http {
                urls, refresh_ms, ..
            } = &binding.transport
            {
                interval = refresh_ms.unwrap_or(interval);
                ensure!(
                    urls.contains_key(&def.query),
                    "missing URL for {}",
                    def.query
                );
            }
            allowed
                .entry(w.instance.clone())
                .or_default()
                .insert(def.query.clone());

            let raw_config: BTreeMap<String, Value> = w
                .config
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let seed_config = sanitize_config(&def.config, raw_config, false).unwrap_or_default();
            match def.role {
                Role::Toolbar => seed_device.toolbars.push(ToolbarLayoutItem {
                    id: w.id.clone(),
                    instance: w.instance.clone(),
                    widget: w.widget.clone(),
                    config: seed_config,
                }),
                Role::Card => {
                    let spans = def
                        .resolved_allowed_spans()
                        .unwrap_or_else(|| vec![4, 6, 8, 12]);
                    let mut default_span = def.resolved_default_span().unwrap_or(12);
                    if binding.full_width {
                        default_span = if spans.contains(&12) {
                            12
                        } else {
                            *spans.last().unwrap_or(&12)
                        };
                    }
                    let span = match w.span {
                        Some(s) => {
                            ensure!(
                                valid_span(s) && spans.contains(&s),
                                "invalid span {} for widget {}",
                                s,
                                w.id
                            );
                            s
                        }
                        None => default_span,
                    };
                    let title_raw = w
                        .title
                        .as_deref()
                        .or_else(|| w.config.get("title").and_then(Value::as_str))
                        .unwrap_or("");
                    let title = sanitize_title(title_raw, false).unwrap_or_default();
                    seed_device.cards.push(CardLayoutItem {
                        id: w.id.clone(),
                        instance: w.instance.clone(),
                        widget: w.widget.clone(),
                        span,
                        title,
                        config: seed_config,
                    });
                }
            }

            let mut entry = serde_json::Map::from_iter([
                ("id".into(), json!(w.id)),
                ("extension".into(), json!(ext.id)),
                ("module".into(), json!(format!("/modules/{}.js", ext.id))),
                ("element".into(), json!(def.element)),
                ("instance".into(), json!(w.instance)),
                ("query".into(), json!(def.query)),
                ("config".into(), json!(w.config)),
                ("refresh_ms".into(), json!(interval)),
                ("full_width".into(), json!(binding.full_width)),
                ("role".into(), json!(def.role)),
            ]);
            if let Some(span) = def.resolved_default_span() {
                entry.insert("default_span".into(), json!(span));
            }
            if let Some(spans) = def.resolved_allowed_spans() {
                entry.insert("allowed_spans".into(), json!(spans));
            }
            legacy_widgets.push(Value::Object(entry));
        }
    }

    let mut instances = HashMap::new();
    for (name, binding) in &config.instances {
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
                let required = allowed.get(name).cloned().unwrap_or_default();
                Source::Process(Box::new(process::Process::new(
                    pkg.binary()?,
                    name,
                    config,
                    required,
                )?))
            }
            Transport::Http {
                urls,
                bearer_token_env,
                refresh_ms,
            } => Source::http(
                client.clone(),
                urls,
                bearer_token_env.as_deref(),
                *refresh_ms,
            )?,
        };
        instances.insert(
            name.clone(),
            Arc::new(Mutex::new(Instance::new(source, idle))),
        );
    }

    let registry = Arc::new(Registry {
        instances,
        closing: AtomicBool::new(false),
        allowed,
        layouts: LayoutStore::new(catalog, seed_device, config.layout_file),
    });

    let layout_route = Router::new()
        .route(
            "/api/layout",
            get(get_layout).put(put_layout).delete(delete_layout),
        )
        .layer(DefaultBodyLimit::max(layout::MAX_LAYOUT_BODY_BYTES + 1));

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
            "/layout.js",
            get((
                [(header::CONTENT_TYPE, "text/javascript")],
                include_str!("../web/layout.js"),
            )),
        )
        .route(
            "/editor.js",
            get((
                [(header::CONTENT_TYPE, "text/javascript")],
                include_str!("../web/editor.js"),
            )),
        )
        .route(
            "/style.css",
            get((
                [(header::CONTENT_TYPE, "text/css")],
                include_str!("../web/style.css"),
            )),
        )
        .route("/api/widgets", get(Json(legacy_widgets)))
        .route("/api/catalog", get(get_catalog))
        .merge(layout_route)
        .route("/api/data/{instance}/{query}", get(data))
        .with_state(registry.clone());
    Ok((app, registry))
}

async fn get_catalog(State(registry): State<Arc<Registry>>) -> Json<CatalogResponse> {
    Json(registry.layouts.catalog_response())
}

async fn get_layout(State(registry): State<Arc<Registry>>) -> Json<Value> {
    let doc = registry.layouts.get().await;
    Json(serde_json::to_value(doc).unwrap_or_else(|_| json!({"version":3})))
}

async fn put_layout(
    State(registry): State<Arc<Registry>>,
    body: Bytes,
) -> (StatusCode, Json<Value>) {
    match registry.layouts.put(&body).await {
        Ok(doc) => (
            StatusCode::OK,
            Json(serde_json::to_value(doc).unwrap_or_else(|_| json!({"version":3}))),
        ),
        Err((status, message)) => (
            status,
            Json(json!({"error": message, "persistence": registry.layouts.persistence_mode()})),
        ),
    }
}

async fn delete_layout(State(registry): State<Arc<Registry>>) -> (StatusCode, Json<Value>) {
    match registry.layouts.delete().await {
        Ok(doc) => (
            StatusCode::OK,
            Json(serde_json::to_value(doc).unwrap_or_else(|_| json!({"version":3}))),
        ),
        Err((status, message)) => (
            status,
            Json(json!({"error": message, "persistence": registry.layouts.persistence_mode()})),
        ),
    }
}

async fn data(
    State(registry): State<Arc<Registry>>,
    Path(key): Path<(String, String)>,
) -> (StatusCode, Json<Value>) {
    if !registry
        .allowed
        .get(&key.0)
        .is_some_and(|queries| queries.contains(&key.1))
    {
        return (StatusCode::NOT_FOUND, Json(json!({"error":"未知查询"})));
    }
    // A disconnected HTTP client must not leave half a frame in the session.
    let result = tokio::spawn(async move {
        Instance::sample(&registry.instances[&key.0], &key.1, &registry.closing).await
    })
    .await
    .unwrap_or(Err("数据源不可用或响应无效"));
    match result {
        Ok(value) => (StatusCode::OK, Json(value)),
        Err(message) => (StatusCode::BAD_GATEWAY, Json(json!({"error":message}))),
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
    let config: Config = toml::from_str(&fs::read_to_string(file)?)?;
    let access = config.access.clone();
    let (app, registry) = load(config)?;
    access.serve(app, registry).await
}

async fn serve<L: axum::serve::Listener<Addr: std::fmt::Debug>>(
    listener: L,
    app: Router,
    registry: Arc<Registry>,
) -> Result<()> {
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
