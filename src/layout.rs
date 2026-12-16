use crate::{
    package::{Role, WidgetConfigField, valid_span},
    valid,
};
use axum::http::StatusCode;
use rustix::fs::Access as FsAccess;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tokio::sync::Mutex;

pub const MAX_LAYOUT_BODY_BYTES: usize = 256 * 1024;
const MAX_TOOLBARS_PER_VIEW: usize = 16;
const MAX_CARDS_PER_VIEW: usize = 64;
const MAX_ID_BYTES: usize = 64;
const MAX_TITLE_CHARS: usize = 64;
const MAX_CONFIG_TEXT_BYTES: usize = 256;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize)]
pub struct CatalogItem {
    pub instance: String,
    pub extension: String,
    pub widget: String,
    pub element: String,
    pub module: String,
    pub query: String,
    pub refresh_ms: u32,
    pub full_width: bool,
    pub title: String,
    pub description: String,
    pub role: Role,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_span: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_spans: Option<Vec<u8>>,
    pub config_schema: Vec<WidgetConfigField>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CatalogResponse {
    pub items: Vec<CatalogItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolbarLayoutItem {
    pub id: String,
    pub instance: String,
    pub widget: String,
    #[serde(default)]
    pub config: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CardLayoutItem {
    pub id: String,
    pub instance: String,
    pub widget: String,
    pub span: u8,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub config: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceLayout {
    #[serde(default)]
    pub toolbars: Vec<ToolbarLayoutItem>,
    #[serde(default)]
    pub cards: Vec<CardLayoutItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LayoutDocument {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistence: Option<String>,
    pub desktop: DeviceLayout,
    pub mobile: DeviceLayout,
}

pub struct LayoutStore {
    catalog: Vec<CatalogItem>,
    by_key: HashMap<(String, String), usize>,
    seed: LayoutDocument,
    file: Option<PathBuf>,
    lock: Mutex<()>,
}

impl LayoutStore {
    pub fn new(
        catalog: Vec<CatalogItem>,
        seed_device: DeviceLayout,
        file: Option<PathBuf>,
    ) -> Self {
        let mut by_key = HashMap::with_capacity(catalog.len());
        for (idx, item) in catalog.iter().enumerate() {
            by_key.insert((item.instance.clone(), item.widget.clone()), idx);
        }
        let seed = LayoutDocument {
            version: 3,
            persistence: None,
            desktop: seed_device.clone(),
            mobile: seed_device,
        };
        Self {
            catalog,
            by_key,
            seed,
            file,
            lock: Mutex::new(()),
        }
    }

    pub fn catalog_response(&self) -> CatalogResponse {
        CatalogResponse {
            items: self.catalog.clone(),
        }
    }

    pub fn persistence_mode(&self) -> &'static str {
        if self.file.as_deref().is_some_and(is_layout_file_writable) {
            "server"
        } else {
            "browser"
        }
    }

    pub async fn get(&self) -> LayoutDocument {
        let _guard = self.lock.lock().await;
        let persistence = self.persistence_mode();
        if let Some(path) = &self.file
            && let Some(doc) = self.read_stored(path)
        {
            return LayoutDocument {
                persistence: Some(persistence.into()),
                ..doc
            };
        }
        LayoutDocument {
            persistence: Some(persistence.into()),
            ..self.seed.clone()
        }
    }

    pub async fn put(&self, raw_bytes: &[u8]) -> Result<LayoutDocument, (StatusCode, String)> {
        let path = self.file.as_deref().ok_or_else(|| {
            (
                StatusCode::METHOD_NOT_ALLOWED,
                "服务端未配置布局持久化文件".into(),
            )
        })?;
        if !is_layout_file_writable(path) {
            return Err((
                StatusCode::METHOD_NOT_ALLOWED,
                "服务端布局持久化路径不可写".into(),
            ));
        }
        if raw_bytes.len() > MAX_LAYOUT_BODY_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "布局大小超过 256 KiB 上限".into(),
            ));
        }
        let parsed: LayoutDocument = serde_json::from_slice(raw_bytes)
            .map_err(|_| (StatusCode::BAD_REQUEST, "布局 JSON 格式无效".into()))?;
        let cleaned = self
            .validate_strict(parsed)
            .map_err(|msg| (StatusCode::BAD_REQUEST, msg))?;

        let _guard = self.lock.lock().await;
        let serialized = serde_json::to_vec_pretty(&cleaned)
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "布局序列化失败".into()))?;
        let mut payload = serialized;
        payload.push(b'\n');
        atomic_write_0640(path, &payload)
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "布局写入失败".into()))?;

        Ok(LayoutDocument {
            persistence: Some("server".into()),
            ..cleaned
        })
    }

    pub async fn delete(&self) -> Result<LayoutDocument, (StatusCode, String)> {
        let path = self.file.as_deref().ok_or_else(|| {
            (
                StatusCode::METHOD_NOT_ALLOWED,
                "服务端未配置布局持久化文件".into(),
            )
        })?;
        if !is_layout_file_writable(path) {
            return Err((
                StatusCode::METHOD_NOT_ALLOWED,
                "服务端布局持久化路径不可写".into(),
            ));
        }
        let _guard = self.lock.lock().await;
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err((
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "布局路径必须是常规文件".into(),
                    ));
                }
                fs::remove_file(path)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "布局重置失败".into()))?;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err((StatusCode::INTERNAL_SERVER_ERROR, "布局重置失败".into()));
            }
        }
        Ok(LayoutDocument {
            persistence: Some("server".into()),
            ..self.seed.clone()
        })
    }

    fn lookup(&self, instance: &str, widget: &str) -> Option<&CatalogItem> {
        let &idx = self.by_key.get(&(instance.into(), widget.into()))?;
        self.catalog.get(idx)
    }

    fn read_stored(&self, path: &Path) -> Option<LayoutDocument> {
        let meta = fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        let mut bytes = Vec::new();
        file.take(MAX_LAYOUT_BODY_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_LAYOUT_BODY_BYTES {
            return None;
        }
        let parsed: LayoutDocument = serde_json::from_slice(&bytes).ok()?;
        if parsed.version != 3 {
            return None;
        }
        Some(LayoutDocument {
            version: 3,
            persistence: None,
            desktop: self.sanitize_lenient(parsed.desktop),
            mobile: self.sanitize_lenient(parsed.mobile),
        })
    }

    fn validate_strict(&self, doc: LayoutDocument) -> Result<LayoutDocument, String> {
        if doc.version != 3 {
            return Err("布局版本必须为 3".into());
        }
        let desktop = self.validate_device_strict(doc.desktop, "desktop")?;
        let mobile = self.validate_device_strict(doc.mobile, "mobile")?;
        Ok(LayoutDocument {
            version: 3,
            persistence: None,
            desktop,
            mobile,
        })
    }

    fn validate_device_strict(
        &self,
        device: DeviceLayout,
        label: &str,
    ) -> Result<DeviceLayout, String> {
        if device.toolbars.len() > MAX_TOOLBARS_PER_VIEW {
            return Err(format!("{label} 工具栏数量超过上限"));
        }
        if device.cards.len() > MAX_CARDS_PER_VIEW {
            return Err(format!("{label} 卡片数量超过上限"));
        }
        let mut seen_ids = HashSet::new();
        let mut toolbars = Vec::with_capacity(device.toolbars.len());
        for tb in device.toolbars {
            if !valid(&tb.id) || tb.id.len() > MAX_ID_BYTES || !seen_ids.insert(tb.id.clone()) {
                return Err(format!("{label} 工具栏 ID 非法或重复"));
            }
            let item = self
                .lookup(&tb.instance, &tb.widget)
                .ok_or_else(|| format!("未知组件 {}/{}", tb.instance, tb.widget))?;
            if item.role != Role::Toolbar {
                return Err(format!("组件 {}/{} 不是工具栏", tb.instance, tb.widget));
            }
            let config = sanitize_config(&item.config_schema, tb.config, true)?;
            toolbars.push(ToolbarLayoutItem {
                id: tb.id,
                instance: tb.instance,
                widget: tb.widget,
                config,
            });
        }
        let mut cards = Vec::with_capacity(device.cards.len());
        for card in device.cards {
            if !valid(&card.id) || card.id.len() > MAX_ID_BYTES || !seen_ids.insert(card.id.clone())
            {
                return Err(format!("{label} 卡片 ID 非法或重复"));
            }
            let item = self
                .lookup(&card.instance, &card.widget)
                .ok_or_else(|| format!("未知组件 {}/{}", card.instance, card.widget))?;
            if item.role != Role::Card {
                return Err(format!("组件 {}/{} 不是卡片", card.instance, card.widget));
            }
            let allowed = item.allowed_spans.as_deref().unwrap_or(&[4, 6, 8, 12]);
            if !valid_span(card.span) || !allowed.contains(&card.span) {
                return Err(format!("卡片 {} 列宽 {} 不在允许范围", card.id, card.span));
            }
            let title = sanitize_title(&card.title, true)?;
            let config = sanitize_config(&item.config_schema, card.config, true)?;
            cards.push(CardLayoutItem {
                id: card.id,
                instance: card.instance,
                widget: card.widget,
                span: card.span,
                title,
                config,
            });
        }
        Ok(DeviceLayout { toolbars, cards })
    }

    fn sanitize_lenient(&self, device: DeviceLayout) -> DeviceLayout {
        let mut seen_ids = HashSet::new();
        let mut toolbars = Vec::new();
        for tb in device.toolbars.into_iter().take(MAX_TOOLBARS_PER_VIEW) {
            if !valid(&tb.id) || tb.id.len() > MAX_ID_BYTES || !seen_ids.insert(tb.id.clone()) {
                continue;
            }
            let Some(item) = self.lookup(&tb.instance, &tb.widget) else {
                continue;
            };
            if item.role != Role::Toolbar {
                continue;
            }
            let config = sanitize_config(&item.config_schema, tb.config, false).unwrap_or_default();
            toolbars.push(ToolbarLayoutItem {
                id: tb.id,
                instance: tb.instance,
                widget: tb.widget,
                config,
            });
        }
        let mut cards = Vec::new();
        for card in device.cards.into_iter().take(MAX_CARDS_PER_VIEW) {
            if !valid(&card.id) || card.id.len() > MAX_ID_BYTES || !seen_ids.insert(card.id.clone())
            {
                continue;
            }
            let Some(item) = self.lookup(&card.instance, &card.widget) else {
                continue;
            };
            if item.role != Role::Card {
                continue;
            }
            let allowed = item.allowed_spans.as_deref().unwrap_or(&[4, 6, 8, 12]);
            let default_span = item.default_span.unwrap_or(12);
            let span = if valid_span(card.span) && allowed.contains(&card.span) {
                card.span
            } else {
                default_span
            };
            let title = sanitize_title(&card.title, false).unwrap_or_default();
            let config =
                sanitize_config(&item.config_schema, card.config, false).unwrap_or_default();
            cards.push(CardLayoutItem {
                id: card.id,
                instance: card.instance,
                widget: card.widget,
                span,
                title,
                config,
            });
        }
        DeviceLayout { toolbars, cards }
    }
}

pub fn sanitize_title(raw: &str, strict: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.chars().any(char::is_control) {
        if strict {
            return Err("卡片标题包含非法控制字符".into());
        }
        return Ok(trimmed
            .chars()
            .filter(|c| !c.is_control())
            .take(MAX_TITLE_CHARS)
            .collect());
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        if strict {
            return Err(format!("卡片标题超过 {MAX_TITLE_CHARS} 个字符"));
        }
        return Ok(trimmed.chars().take(MAX_TITLE_CHARS).collect());
    }
    Ok(trimmed.to_owned())
}

pub fn sanitize_config(
    schema: &[WidgetConfigField],
    raw: BTreeMap<String, Value>,
    strict: bool,
) -> Result<BTreeMap<String, Value>, String> {
    let by_key: HashMap<&str, &WidgetConfigField> =
        schema.iter().map(|f| (f.key.as_str(), f)).collect();
    let mut cleaned = BTreeMap::new();
    for (key, value) in raw {
        let Some(&field) = by_key.get(key.as_str()) else {
            if strict {
                return Err(format!("非法配置键: {key}"));
            }
            continue;
        };
        let valid_value = match field.kind.as_str() {
            "select" => match value {
                Value::String(s) if field.options.iter().any(|o| o.value == s) => {
                    Some(Value::String(s))
                }
                _ => None,
            },
            "toggle" => match value {
                Value::Bool(b) => Some(Value::String(if b { "true" } else { "false" }.into())),
                Value::String(s) if s == "true" || s == "false" => Some(Value::String(s)),
                _ => None,
            },
            "text" => match value {
                Value::String(s) if s.len() <= MAX_CONFIG_TEXT_BYTES && !s.contains('\0') => {
                    Some(Value::String(s))
                }
                _ => None,
            },
            _ => None,
        };
        match valid_value {
            Some(v) => {
                cleaned.insert(key, v);
            }
            None if strict => {
                return Err(format!("配置项 {key} 的值无效"));
            }
            None => {}
        }
    }
    Ok(cleaned)
}

fn parent_dir(path: &Path) -> Option<&Path> {
    let parent = path.parent()?;
    if parent.as_os_str().is_empty() {
        Some(Path::new("."))
    } else {
        Some(parent)
    }
}

pub fn is_layout_file_writable(path: &Path) -> bool {
    let Some(parent) = parent_dir(path) else {
        return false;
    };
    if !parent.is_dir() {
        return false;
    }
    if let Ok(meta) = fs::symlink_metadata(path)
        && (meta.file_type().is_symlink() || !meta.is_file())
    {
        return false;
    }
    rustix::fs::access(parent, FsAccess::WRITE_OK | FsAccess::EXEC_OK).is_ok()
}

fn atomic_write_0640(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = parent_dir(path).ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent dir")
    })?;
    if let Ok(meta) = fs::symlink_metadata(path)
        && (meta.file_type().is_symlink() || !meta.is_file())
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "target is not a regular file",
        ));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("layout.json");
    let pid = std::process::id();
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".{name}.tmp.{pid}.{seq}"));

    let write_result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o640)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.set_permissions(fs::Permissions::from_mode(0o640))?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)?;
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}
