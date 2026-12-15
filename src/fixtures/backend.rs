// Compiled by the host tests into a real ELF, executed through the sealed memfd.
use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, Write},
    path::Path,
    thread::sleep,
    time::Duration,
};

fn main() {
    assert!(std::env::vars_os().next().is_none());
    let dir = Path::new(env!("TEST_DIR"));
    let mode = fs::read_to_string(dir.join("mode")).unwrap();
    let mut log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("log"))
        .unwrap();
    writeln!(log, "{}", std::process::id()).unwrap();
    for (index, line) in io::stdin().lock().lines().enumerate() {
        let line = line.unwrap();
        writeln!(log, "{line}").unwrap();
        let id = index + 1;
        let result = if index == 0 {
            match mode.as_str() {
                "missing" => r#"{"queries":["other"]}"#,
                "malformed" => r#"{"queries":[true]}"#,
                _ => r#"{"queries":["snapshot","hidden"]}"#,
            }
        } else if line.contains("\"shutdown\"") {
            println!(r#"{{"jsonrpc":"2.0","id":{id},"result":null}}"#);
            if mode == "hang" {
                sleep(Duration::from_secs(60));
            }
            writeln!(log, "exit").unwrap();
            return;
        } else {
            match mode.as_str() {
                "wrong-id" => {
                    println!(r#"{{"jsonrpc":"2.0","id":99,"result":0}}"#);
                    continue;
                }
                "crash" => std::process::exit(1),
                "timeout" => sleep(Duration::from_secs(60)),
                "invalid" => {
                    println!("invalid");
                    continue;
                }
                "slow" => sleep(Duration::from_millis(250)),
                _ => {}
            }
            r#"{"sample":42}"#
        };
        println!(r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#);
    }
}
