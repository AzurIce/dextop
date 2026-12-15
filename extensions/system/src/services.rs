use rustix::fs::{Mode, OFlags, fstat, open, openat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, fs::File, io::Read, os::fd::OwnedFd, path::Path, time::Instant};

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    services: Vec<Service>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Service {
    unit: String,
    group: String,
    name: String,
    #[serde(skip)]
    previous: Option<(u64, u64)>,
}

impl Config {
    pub fn parse(value: &Value) -> Option<Self> {
        let config: Self = serde_json::from_value(value.clone()).ok()?;
        let mut units = HashSet::new();
        let mut names = HashSet::new();
        let label = |s: &str| {
            !s.is_empty()
                && s.trim() == s
                && s.chars().count() <= 48
                && !s.contains(char::is_control)
        };
        if config.services.len() > 64 {
            return None;
        }
        for s in &config.services {
            let id = s.unit.strip_suffix(".service")?;
            if id.is_empty()
                || id.starts_with('.')
                || id.contains("..")
                || s.unit.len() > 255
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-@.:".contains(&b))
                || !units.insert(&s.unit)
                || !names.insert(&s.name)
                || !label(&s.name)
                || !label(&s.group)
            {
                return None;
            }
        }
        Some(config)
    }
}

const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW);

fn counter(dir: &OwnedFd, file: &str, key: Option<&str>) -> Option<u64> {
    let fd = openat(dir, file, FLAGS, Mode::empty()).ok()?;
    let mut text = String::new();
    File::from(fd).take(65536).read_to_string(&mut text).ok()?;
    match key {
        None => text.trim().parse().ok(),
        Some(key) => text.lines().find_map(|line| {
            let mut fields = line.split_whitespace();
            if fields.next()? != key {
                return None;
            }
            fields.next()?.parse().ok()
        }),
    }
}

pub struct Profiler {
    config: Config,
    last: Option<Instant>,
}

impl Profiler {
    pub fn new(config: Config) -> Self {
        Self { config, last: None }
    }

    pub fn append(&mut self, snapshot: &mut Value, cores: usize) {
        if self.config.services.is_empty() {
            return;
        }
        snapshot["profile"] = self.sample(
            Path::new("/sys/fs/cgroup/system.slice"),
            cores,
            Instant::now(),
        );
    }

    fn sample(&mut self, root: &Path, cores: usize, now: Instant) -> Value {
        let elapsed = self
            .last
            .replace(now)
            .map(|t| now.duration_since(t).as_micros() as u64)
            .filter(|us| (200_000..=5_000_000).contains(us));
        let slice = open(root, FLAGS | OFlags::DIRECTORY, Mode::empty()).ok();
        let mut rows = vec![];
        for s in &mut self.config.services {
            // Pin one generation of the cgroup across all reads.
            let dir = slice.as_ref().and_then(|root| {
                openat(
                    root,
                    s.unit.as_str(),
                    FLAGS | OFlags::DIRECTORY,
                    Mode::empty(),
                )
                .ok()
            });
            let cpu = dir.as_ref().and_then(|d| {
                Some((
                    fstat(d).ok()?.st_ino,
                    counter(d, "cpu.stat", Some("usage_usec"))?,
                ))
            });
            let previous = std::mem::replace(&mut s.previous, cpu);
            let delta = cpu
                .zip(previous)
                .filter(|((inode, _), (old, _))| inode == old)
                .and_then(|((_, usage), (_, base))| usage.checked_sub(base))
                .filter(|delta| elapsed.is_some_and(|us| cores > 0 && *delta <= us * cores as u64));
            let memory = dir
                .as_ref()
                .and_then(|d| counter(d, "memory.current", None));
            let file = dir
                .as_ref()
                .and_then(|d| counter(d, "memory.stat", Some("file")));
            rows.push(
                json!({"group":s.group,"name":s.name,"cpu_us":delta,"bytes":memory,"file":file}),
            );
        }
        json!({"cores":cores,"elapsed_us":elapsed,"services":rows})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    #[test]
    fn config_boundary() {
        let valid = json!({"name":"A","unit":"a.service","group":"G"});
        for unit in [
            "../a.service",
            "/a.service",
            "a/b.service",
            "a.socket",
            "a.service\n",
            ".service",
            "a\\b.service",
            "a..b.service",
        ] {
            let mut bad = valid.clone();
            bad["unit"] = unit.into();
            assert!(Config::parse(&json!({"services":[bad]})).is_none());
        }
        for invalid in [
            json!({"root":"/tmp"}),
            json!({"services":[valid,valid]}),
            json!({"services":[valid,{"unit":"a.service","name":"B","group":"H"}]}),
            json!({"services":[{"unit":"a.service","name":" ","group":"G"}]}),
        ] {
            assert!(Config::parse(&invalid).is_none());
        }
    }

    #[test]
    fn cgroup_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("a.service");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("memory.current"), "1048576\n").unwrap();
        fs::write(dir.join("memory.stat"), "anon 3\nfile 524288\nfile_dirty 9").unwrap();
        let mut profiler = Profiler::new(
            Config::parse(&json!({"services":[{"name":"A","unit":"a.service","group":"G"}]}))
                .unwrap(),
        );
        let start = Instant::now();
        let mut read = |sec, usage| {
            fs::write(dir.join("cpu.stat"), format!("usage_usec {usage}\n")).unwrap();
            profiler.sample(tmp.path(), 2, start + Duration::from_secs(sec))
        };
        let first = read(0, 123);
        assert!(first["services"][0]["cpu_us"].is_null());
        assert_eq!(first["services"][0]["bytes"], 1048576);
        assert_eq!(first["services"][0]["file"], 524288);
        let next = read(1, 500123);
        assert_eq!(next["elapsed_us"], 1000000);
        assert_eq!(next["services"][0]["cpu_us"], 500000);
        assert!(read(2, 1)["services"][0]["cpu_us"].is_null());
        assert!(read(9, 2)["services"][0]["cpu_us"].is_null());
        fs::rename(&dir, tmp.path().join("old")).unwrap();
        fs::create_dir(&dir).unwrap();
        assert!(read(10, 999)["services"][0]["cpu_us"].is_null());
        fs::remove_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(tmp.path().join("old"), dir).unwrap();
        assert!(
            profiler.sample(tmp.path(), 2, Instant::now() + Duration::from_secs(11))["services"][0]
                ["bytes"]
                .is_null()
        );
    }
}
