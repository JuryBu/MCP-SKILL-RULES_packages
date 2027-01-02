use super::*;

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../../tests/ops/fixtures/codex-route.json"
    ))
    .unwrap()
}

#[test]
fn only_the_selected_provider_counts() {
    for row in vectors()["routes"].as_array().unwrap() {
        let actual = selected_port(row[1].as_str().unwrap(), row[2].as_str());
        assert_eq!(json!(actual), row[3], "{}", row[0]);
    }
}

#[test]
fn all_project_fields_must_be_neutral() {
    for row in vectors()["projects"].as_array().unwrap() {
        assert_eq!(
            neutral_project(row[1].as_str().unwrap()),
            row[2].as_bool().unwrap(),
            "{}",
            row[0]
        );
    }
}

#[test]
fn verify_owner_and_listener_before_blocking() {
    let base = Path::new(if cfg!(windows) {
        r"C:\example"
    } else {
        "/example"
    });
    let home = base.join("home");
    let root = base.join("state");
    let folder = root.join("test-state");
    let profile_path = folder.join("inner-managed-profile.json");
    let state_path = folder.join("managed-runtime.json");
    let startup_path = root.join("codex-outer-runtime-startup.json");
    let now = DateTime::parse_from_rfc3339("2021-02-03T04:05:08.000Z")
        .unwrap()
        .timestamp_millis();
    for row in vectors()["listeners"].as_array().unwrap() {
        let field = row[2].as_str().unwrap();
        let group = row[1].as_str().unwrap();
        let mut profile = json!({
            "schemaVersion": 1, "ownerId": "example", "nativeSourceId": "desktop",
            "mode": "production", "codexHome": home, "outerStateRoot": root, "stateRoot": folder,
            "innerPort": 32123, "ports": {"inner": 32123}, "managedStatePath": state_path,
        });
        let mut live = json!({
            "schemaVersion": 1, "ownerId": "example", "nativeSourceId": "desktop",
            "state": "running", "healthy": true, "livenessAt": "2021-02-03T04:05:07.000Z", "pid": 100,
            "front": {"pid": 100, "host": "127.0.0.1", "port": 32123, "listening": true},
            "coordinator": {"running": true, "nativeHealthy": true},
            "innerEndpoint": {"host": "127.0.0.1", "port": 32123}, "nativeSource": {"healthy": true},
        });
        if group == "profile" {
            profile[field] = row[3].clone();
        }
        let body = profile.to_string();
        let mut startup = json!({
            "schemaVersion": 1, "enabled": true, "innerManagedProfilePath": profile_path,
            "innerManagedProfileSha256": format!("{:x}", Sha256::digest(body.as_bytes())),
        });
        match group {
            "profile" => {}
            "startup" => startup[field] = row[3].clone(),
            "live" => live[field] = row[3].clone(),
            "front" | "coordinator" | "innerEndpoint" | "nativeSource" => {
                live[group][field] = row[3].clone()
            }
            _ => panic!("unrecognized fixture"),
        }
        let read = |path: &Path, _limit| {
            if path == startup_path {
                Some(startup.to_string())
            } else if path == profile_path {
                Some(body.clone())
            } else if path == state_path {
                Some(live.to_string())
            } else {
                None
            }
        };
        let valid = desktop_listener(32123, &home, &root, || now, read).is_some();
        assert_eq!(valid, row[4].as_bool().unwrap(), "{}", row[0]);
        assert!(desktop_listener(32124, &home, &root, || now, read).is_none());
    }
}

#[test]
fn only_classify_nonzero_terminal_errors() {
    for row in vectors()["exits"].as_array().unwrap() {
        let exit = row[1].as_i64().map(|code| code as i32);
        let diagnosis = diagnose_exit(exit, row[2].as_bool().unwrap(), row[3].as_str().unwrap());
        let Some(error) = diagnosis else {
            assert!(row[4].is_null(), "{}", row[0]);
            continue;
        };
        assert_eq!(error["classification"], row[4], "{}", row[0]);
        assert_eq!(error["priorWebSocket503"], row[5], "{}", row[0]);
        assert_eq!(error["code"], "codex_execution_failed");
        assert_eq!(error["retryable"], false);
        let message = error["message"].as_str().unwrap();
        assert!(!message.contains("http:") && !message.contains("32123"));
    }
}

struct TempTree(PathBuf);
impl Drop for TempTree {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn inspect_isolated_layers_and_real_files() {
    let parent = env::temp_dir();
    let base = parent.join(format!(
        "sandbox-route-{}",
        Utc::now().timestamp_nanos_opt().unwrap()
    ));
    fs::create_dir(&base).unwrap();
    let _cleanup = TempTree(base.clone());
    let home = base.join(".codex");
    let job = base.join("nested").join("work");
    let project = base.join("nested").join(".codex");
    let state = base.join(".codex-toolkit").join("napcat-mcp").join("state");
    let folder = state.join("test");
    let system = base.join("admin");
    let policy = system.join("OpenAI").join("Codex");
    for dir in [&home, &job, &project, &folder, &policy] {
        fs::create_dir_all(dir).unwrap();
    }
    let config = home.join("config.toml");
    let startup = state.join("codex-outer-runtime-startup.json");
    let layer = project.join("config.toml");
    let profile = folder.join("inner-managed-profile.json");
    let runtime = folder.join("managed-runtime.json");
    let spell = |path: &Path| {
        if cfg!(windows) {
            PathBuf::from(
                path.to_str()
                    .unwrap()
                    .to_ascii_uppercase()
                    .replace('\\', "/"),
            )
        } else {
            path.to_owned()
        }
    };
    let work = spell(&job);
    let check = |setting: &str, option: Option<&str>| {
        check_route(&base, work.ancestors().take(3), option, |name| match name {
            "ProgramData" => Some(system.clone().into_os_string()),
            "CODEX_HOME" | "CODEX_TOOLKIT_NAPCAT_DATA_ROOT" => Some("".into()),
            key if key == setting => Some("specified".into()),
            _ => None,
        })
    };
    let body = json!({
        "schemaVersion":1,"ownerId":"unit","nativeSourceId":"example","mode":"production",
        "codexHome":spell(&home),"outerStateRoot":spell(&state),"stateRoot":folder,
        "innerPort":32123,"ports":{"inner":32123},"managedStatePath":spell(&runtime),
    })
    .to_string();
    let mut descriptor = json!({
        "schemaVersion":1,"enabled":true,"innerManagedProfilePath":spell(&profile),
        "innerManagedProfileSha256":format!("{:x}", Sha256::digest(body.as_bytes())),
    });
    let active = json!({
        "schemaVersion":1,"ownerId":"unit","nativeSourceId":"example",
        "state":"running","healthy":true,"pid":50,
        "livenessAt":Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
        "front":{"pid":50,"host":"127.0.0.1","port":32123,"listening":true},
        "innerEndpoint":{"host":"127.0.0.1","port":32123},"nativeSource":{"healthy":true},
        "coordinator":{"running":true,"nativeHealthy":true},
    })
    .to_string();
    let examples = vectors();
    fs::write(&config, examples["routes"][0][1].as_str().unwrap()).unwrap();
    fs::write(&startup, descriptor.to_string()).unwrap();
    fs::write(&profile, body).unwrap();
    fs::write(&runtime, &active).unwrap();
    fs::write(&layer, examples["projects"][3][1].as_str().unwrap()).unwrap();
    assert!(check("", None));
    assert!(!check("", Some("model_provider=missing")));
    for key in examples["environment"].as_array().unwrap() {
        assert!(!check(key.as_str().unwrap(), None), "{key}");
    }
    for name in ["managed_config.toml", "requirements.toml"] {
        let file = policy.join(name);
        fs::write(&file, "").unwrap();
        assert!(!check("", None));
        fs::remove_file(file).unwrap();
    }
    for bad in [
        "model_provider='other'",
        "[profiles.other]",
        &" ".repeat(65537),
    ] {
        fs::write(&layer, bad).unwrap();
        assert!(!check("", None));
    }
    fs::remove_file(&layer).unwrap();
    assert!(check("", None));
    fs::write(&runtime, "{").unwrap();
    assert!(!check("", None));
    fs::write(&runtime, active).unwrap();
    for bad in [
        "../test",
        "/test/inner-managed-profile.json",
        r"\test\inner-managed-profile.json",
        "alt:stream",
    ] {
        descriptor["innerManagedProfilePath"] = json!(bad);
        fs::write(&startup, descriptor.to_string()).unwrap();
        assert!(!check("", None));
    }
    descriptor["innerManagedProfilePath"] = json!(profile);
    fs::write(&startup, descriptor.to_string()).unwrap();
    let linked = base.join("alias");
    #[cfg(windows)]
    let result = std::os::windows::fs::symlink_dir(&folder, &linked);
    #[cfg(unix)]
    let result = std::os::unix::fs::symlink(&folder, &linked);
    match result {
        Ok(()) => {
            assert!(read_file(&linked.join("managed-runtime.json"), 524288).is_none());
        }
        Err(error) if cfg!(windows) && error.raw_os_error() == Some(1314) => {
            eprintln!(
                "Windows disallowed symlink creation; verify a directory junction separately"
            );
        }
        Err(error) => panic!("fixture link failed: {error}"),
    }
    #[cfg(windows)]
    {
        assert!(!local_path(Path::new(
            r"C:\state\managed-runtime.json:other"
        )));
        assert!(!same_path(&folder, &base.join("state-suffix")));
        assert!(same_path(&home, &spell(&home).join("")));
    }
    assert!(check("", None));
}
