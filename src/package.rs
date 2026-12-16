use crate::valid;
use anyhow::{Context, Result, ensure};
use rustix::fs::{self, Dir, Mode, OFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{Cursor, Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

pub const TARGET: &str = env!("DEXTOP_TARGET");
const MAX_FILES: usize = 64;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_ARCHIVE: usize = MAX_BYTES + 128 * 1024;
const MANIFEST: &str = "extension.toml";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub id: String,
    pub module: String,
    #[serde(default)]
    pub executables: BTreeMap<String, String>,
    pub widgets: Vec<Definition>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Card,
    Toolbar,
}

fn default_role() -> Role {
    Role::Card
}

pub fn valid_span(span: u8) -> bool {
    matches!(span, 4 | 6 | 8 | 12)
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WidgetConfigOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WidgetConfigField {
    pub key: String,
    pub label: String,
    pub kind: String,
    #[serde(default)]
    pub default: String,
    #[serde(default)]
    pub options: Vec<WidgetConfigOption>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub id: String,
    pub element: String,
    pub query: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "default_role")]
    pub role: Role,
    #[serde(default)]
    pub default_span: Option<u8>,
    #[serde(default)]
    pub allowed_spans: Option<Vec<u8>>,
    #[serde(default)]
    pub config: Vec<WidgetConfigField>,
}

impl Definition {
    pub fn resolved_default_span(&self) -> Option<u8> {
        match self.role {
            Role::Toolbar => self.default_span,
            Role::Card => Some(self.default_span.unwrap_or(12)),
        }
    }

    pub fn resolved_allowed_spans(&self) -> Option<Vec<u8>> {
        match self.role {
            Role::Toolbar => self.allowed_spans.clone(),
            Role::Card => Some(
                self.allowed_spans
                    .clone()
                    .unwrap_or_else(|| vec![4, 6, 8, 12]),
            ),
        }
    }
}

pub struct Package {
    pub manifest: Manifest,
    pub digest: String,
    files: Files,
}

#[derive(Default)]
struct Files {
    entries: BTreeMap<String, Vec<u8>>,
    total: usize,
}

fn check_path(path: &str) -> Result<()> {
    ensure!(
        path.len() <= 240
            && path.split('/').count() <= 12
            && path.split('/').all(|part| !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))),
        "unsafe package path"
    );
    Ok(())
}

fn bounded(reader: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "package size limit exceeded");
    Ok(bytes)
}

const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

impl Files {
    fn add(&mut self, name: &str, reader: impl Read) -> Result<()> {
        check_path(name)?;
        ensure!(self.entries.len() < MAX_FILES, "too many files");
        let key = name.to_ascii_lowercase();
        for other in self.entries.keys() {
            let other = other.to_ascii_lowercase();
            ensure!(
                key != other
                    && !key.starts_with(&format!("{other}/"))
                    && !other.starts_with(&format!("{key}/")),
                "duplicate or conflicting paths"
            );
        }
        let limit = if name == MANIFEST { 65536 } else { MAX_BYTES };
        let bytes = bounded(reader, limit.min(MAX_BYTES - self.total))?;
        self.total += bytes.len();
        self.entries.insert(name.into(), bytes);
        Ok(())
    }

    // Walk relative to pinned directory descriptors, never following symlinks.
    fn walk(&mut self, root: File, prefix: &str, remaining: &mut usize) -> Result<()> {
        for entry in Dir::read_from(&root)? {
            let entry = entry?;
            let name = entry.file_name().to_str()?;
            if matches!(name, "." | "..") {
                continue;
            }
            ensure!(*remaining > 0, "too many directory entries");
            *remaining -= 1;
            let path = format!("{prefix}{name}");
            check_path(&path)?;
            let file = File::from(fs::openat(&root, name, FLAGS, Mode::empty())?);
            let meta = file.metadata()?;
            if meta.is_dir() {
                self.walk(file, &format!("{path}/"), remaining)?;
            } else {
                ensure!(
                    meta.is_file() && meta.nlink() == 1,
                    "expected a regular file without hard links"
                );
                self.add(&path, file)?;
            }
        }
        Ok(())
    }

    fn archive(&self) -> Result<Vec<u8>> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, bytes) in &self.entries {
            writer.start_file(name, options)?;
            writer.write_all(bytes)?;
        }
        Ok(writer.finish()?.into_inner())
    }

    fn unzip(bytes: &[u8]) -> Result<Self> {
        // Bound metadata before the ZIP library builds its index. Classic ZIP only.
        let end = bytes.len().checked_sub(22).context("truncated ZIP")?;
        let footer = &bytes[end..];
        let count = u16::from_le_bytes([footer[10], footer[11]]) as usize;
        let size = u32::from_le_bytes(footer[12..16].try_into()?) as usize;
        let offset = u32::from_le_bytes(footer[16..20].try_into()?) as usize;
        ensure!(
            footer.starts_with(b"PK\x05\x06")
                && footer[20..] == [0, 0]
                && count <= MAX_FILES
                && size <= 65536
                && offset.checked_add(size) == Some(end)
                && (end < 20 || &bytes[end - 20..end - 16] != b"PK\x06\x07"),
            "invalid or oversized ZIP directory"
        );
        let mut zip = ZipArchive::new(Cursor::new(bytes))?;
        ensure!(zip.len() == count && zip.offset() == 0, "invalid ZIP index");
        zip.validate_header_consistency()?;
        let mut files = Self::default();
        for i in 0..zip.len() {
            let file = zip.by_index(i)?;
            let name = std::str::from_utf8(file.name_raw())?.to_owned();
            ensure!(
                file.name()? == name
                    && file.is_file()
                    && !file.is_symlink()
                    && matches!(
                        file.unix_mode().unwrap_or_default() & 0o170000,
                        0 | 0o100000
                    )
                    && file.compression() == CompressionMethod::Stored
                    && file.size() == file.compressed_size(),
                "expected a regular Stored entry"
            );
            let size = file.size();
            files.add(&name, file)?;
            ensure!(files.entries[&name].len() as u64 == size, "truncated entry");
        }
        Ok(files)
    }

    fn validate(&self) -> Result<Manifest> {
        let raw = self
            .entries
            .get(MANIFEST)
            .context("missing extension.toml")?;
        let m: Manifest = toml::from_str(std::str::from_utf8(raw)?)?;
        check_path(&m.module)?;
        ensure!(
            valid(&m.id)
                && (m.module.ends_with(".js") || m.module.ends_with(".mjs"))
                && !m.widgets.is_empty(),
            "invalid manifest"
        );
        let js = self.entries.get(&m.module).context("missing ESM")?;
        ensure!(
            !js.is_empty() && std::str::from_utf8(js).is_ok(),
            "invalid ESM encoding"
        );
        let mut ids = HashSet::new();
        let mut elements = HashSet::new();
        for def in &m.widgets {
            let valid_layout = match def.role {
                Role::Card => {
                    let default_span = def.default_span.unwrap_or(12);
                    let allowed = def.resolved_allowed_spans().unwrap();
                    let mut spans = HashSet::new();
                    valid_span(default_span)
                        && !allowed.is_empty()
                        && allowed.iter().all(|&s| valid_span(s) && spans.insert(s))
                        && spans.contains(&default_span)
                }
                Role::Toolbar => {
                    let default_ok = def.default_span.is_none_or(valid_span);
                    let allowed_ok = match &def.allowed_spans {
                        None => true,
                        Some(allowed) => {
                            let mut spans = HashSet::new();
                            !allowed.is_empty()
                                && allowed.iter().all(|&s| valid_span(s) && spans.insert(s))
                                && def.default_span.is_none_or(|d| spans.contains(&d))
                        }
                    };
                    default_ok && allowed_ok
                }
            };
            let valid_title = def.title.as_deref().is_none_or(|t| {
                !t.trim().is_empty() && t.len() <= 128 && !t.chars().any(char::is_control)
            });
            let valid_description = def
                .description
                .as_deref()
                .is_none_or(|d| d.len() <= 256 && !d.chars().any(char::is_control));
            let mut config_keys = HashSet::new();
            let valid_config = def.config.len() <= 32
                && def.config.iter().all(|field| {
                    let base_ok = valid(&field.key)
                        && config_keys.insert(&field.key)
                        && !field.label.trim().is_empty()
                        && field.label.len() <= 128
                        && !field.label.chars().any(char::is_control);
                    if !base_ok {
                        return false;
                    }
                    match field.kind.as_str() {
                        "select" => {
                            let mut option_values = HashSet::new();
                            !field.options.is_empty()
                                && field.options.len() <= 64
                                && field.options.iter().all(|o| {
                                    o.value.len() <= 128
                                        && !o.value.contains('\0')
                                        && option_values.insert(o.value.as_str())
                                        && !o.label.trim().is_empty()
                                        && o.label.len() <= 128
                                        && !o.label.chars().any(char::is_control)
                                })
                                && option_values.contains(field.default.as_str())
                        }
                        "toggle" => {
                            matches!(field.default.as_str(), "true" | "false")
                                && field.options.is_empty()
                        }
                        "text" => {
                            field.default.len() <= 256
                                && !field.default.contains('\0')
                                && field.options.is_empty()
                        }
                        _ => false,
                    }
                });
            ensure!(
                valid(&def.id)
                    && ids.insert(&def.id)
                    && valid(&def.query)
                    && def.element.contains('-')
                    && valid(&def.element)
                    && def.element.starts_with(|c: char| c.is_ascii_lowercase())
                    && def.element == def.element.to_ascii_lowercase()
                    && elements.insert(&def.element)
                    && valid_layout
                    && valid_title
                    && valid_description
                    && valid_config,
                "invalid or duplicate widget definition"
            );
        }
        let mut required = HashSet::from([MANIFEST, m.module.as_str()]);
        for (target, path) in &m.executables {
            check_path(path)?;
            ensure!(
                valid(target)
                    && target.contains('-')
                    && path != MANIFEST
                    && path != &m.module
                    && self.entries.get(path).is_some_and(|b| !b.is_empty()),
                "invalid target or missing binary"
            );
            required.insert(path);
        }
        ensure!(
            required.len() == self.entries.len(),
            "undeclared package files"
        );
        Ok(m)
    }
}

impl Package {
    pub fn read(path: &Path) -> Result<Self> {
        ensure!(
            !path.symlink_metadata()?.is_symlink(),
            "symlink at package root"
        );
        let file = File::from(fs::open(path, FLAGS, Mode::empty())?);
        let meta = file.metadata()?;
        let (files, hash) = if meta.is_dir() {
            let mut files = Files::default();
            let mut remaining = MAX_FILES;
            files.walk(file, "", &mut remaining)?;
            let mut hash = Sha256::new();
            hash.update(b"dextop directory\0");
            hash.update(files.archive()?);
            (files, hash.finalize())
        } else {
            ensure!(
                meta.is_file() && path.extension().is_some_and(|s| s == "dext"),
                "expected directory or .dext"
            );
            let bytes = bounded(file, MAX_ARCHIVE)?;
            (Files::unzip(&bytes)?, Sha256::digest(&bytes))
        };
        Ok(Self {
            manifest: files.validate()?,
            digest: format!("{hash:x}"),
            files,
        })
    }

    pub fn module(&self) -> &[u8] {
        &self.files.entries[&self.manifest.module]
    }

    pub fn binary(&self) -> Result<&[u8]> {
        let path = self
            .manifest
            .executables
            .get(TARGET)
            .with_context(|| format!("no executable for {TARGET}"))?;
        Ok(&self.files.entries[path])
    }

    pub fn inspect(&self) {
        let m = &self.manifest;
        println!("# {}  ESM {}  host {TARGET}", m.id, m.module);
        for def in &m.widgets {
            println!("# widget {} -> {}", def.id, def.query);
        }
        for (target, path) in &m.executables {
            println!("# {target} -> {path}");
        }
        println!(
            "# SHA-256 {}\n[trust.{}]\nfrontend = false\nprocess = false",
            self.digest, self.digest
        );
    }
}

pub fn pack(dir: &Path, output: &Path) -> Result<()> {
    ensure!(
        dir.is_dir() && output.extension().is_some_and(|s| s == "dext"),
        "expected directory and .dext output"
    );
    let pkg = Package::read(dir)?;
    let bytes = pkg.files.archive()?;
    Files::unzip(&bytes)?.validate()?;
    File::create_new(output)?.write_all(&bytes)?;
    println!("SHA-256 {:x}", Sha256::digest(&bytes));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_paths_and_conflicts() {
        for name in [
            "../a", "a/../b", "/abs", "a//b", "a/./b", "a\\b", "C:/b", "a\0b", "a/",
        ] {
            assert!(check_path(name).is_err(), "{name:?}");
        }
        let mut files = Files::default();
        files.add("bin/tool", &b"1"[..]).unwrap();
        for name in ["bin/tool", "BIN/TOOL", "bin", "bin/tool/sub"] {
            assert!(files.add(name, &b"2"[..]).is_err());
        }
    }

    #[test]
    fn rejects_bad_archives_before_loading_a_manifest() {
        let mut files = Files::default();
        files.add("foo", &b"data"[..]).unwrap();
        files.add("bar", &b"more"[..]).unwrap();
        let bytes = files.archive().unwrap();
        Files::unzip(&bytes).unwrap();
        for replacement in [b"foo", b"../"] {
            let mut changed = bytes.clone();
            for i in 0..changed.len() - 2 {
                if &changed[i..i + 3] == b"bar" {
                    changed[i..i + 3].copy_from_slice(replacement);
                }
            }
            assert!(Files::unzip(&changed).is_err());
        }
        let mut bad_crc = bytes.clone();
        let at = bytes.windows(4).position(|w| w == b"more").unwrap();
        bad_crc[at] ^= 1;
        assert!(Files::unzip(&bad_crc).is_err());
        assert!(Files::unzip(&bytes[..bytes.len() - 1]).is_err());

        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .add_symlink("entry", "dest", SimpleFileOptions::default())
            .unwrap();
        assert!(Files::unzip(&writer.finish().unwrap().into_inner()).is_err());
    }

    #[test]
    fn limits_count_and_actual_bytes() {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for i in 0..=MAX_FILES {
            writer
                .start_file(format!("file{i}"), SimpleFileOptions::default())
                .unwrap();
        }
        assert!(Files::unzip(&writer.finish().unwrap().into_inner()).is_err());
        let mut files = Files {
            total: MAX_BYTES - 1,
            ..Default::default()
        };
        assert!(files.add("tool", std::io::repeat(42)).is_err());
        assert!(Files::default().add(MANIFEST, std::io::repeat(42)).is_err());
    }
}
