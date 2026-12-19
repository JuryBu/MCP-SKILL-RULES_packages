use serde_json::Value;

pub(crate) const MODELS: [&str; 3] = ["helium", "neon", "carbon"];
pub(crate) const EFFORTS: [&str; 3] = ["low", "medium", "high"];
pub(crate) const RETIRED_HINT: &str = "网页端已将 4_hydrogen 下线替换为 helium，请改用 helium";

pub(crate) fn canonical(raw: &str) -> Option<&'static str> {
    match raw {
        "carbon" | "4_carbon" => Some("carbon"),
        "neon" | "4_neon" => Some("neon"),
        "helium" => Some("helium"),
        _ => None,
    }
}

pub(crate) fn historical(raw: &str) -> Option<&'static str> {
    match raw {
        "hydrogen" | "4_hydrogen" => Some("4_hydrogen"),
        _ => canonical(raw),
    }
}

fn key(raw: &str) -> String {
    raw.trim()
        .replace([' ', '_', '-', '.'], "")
        .to_ascii_lowercase()
}

pub(crate) fn retired(raw: &str) -> bool {
    matches!(key(raw).as_str(), "4hydrogen" | "hydrogen")
}

pub(crate) fn resolve(raw: &str) -> Option<&'static str> {
    canonical(raw).or_else(|| match key(raw).as_str() {
        "4carbon" => Some("carbon"),
        "4neon" => Some("neon"),
        other => canonical(other),
    })
}

pub(crate) fn wire_model(raw: &str, v2: bool) -> Option<&'static str> {
    let model = canonical(raw)?;
    match (model, v2) {
        (_, true) => Some(model),
        ("carbon", false) => Some("4_carbon"),
        ("neon", false) => Some("4_neon"),
        _ => None,
    }
}

pub(crate) fn effort(raw: &str) -> bool {
    EFFORTS.contains(&raw)
}

pub(crate) fn allowed(account: &Value, model: &str) -> bool {
    let Some(canonical) = canonical(model) else {
        return false;
    };
    match &account["models"] {
        Value::Null => canonical != "helium",
        Value::Array(models) => models
            .iter()
            .filter_map(Value::as_str)
            .any(|id| resolve(id) == Some(canonical)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn interop_never_grants_a_new_model() {
        for model in ["4_carbon", "carbon", "4_neon", "neon"] {
            let current = wire_model(model, true);
            let legacy = wire_model(model, false);
            assert_eq!(current, resolve(model));
            assert!(allowed(&json!({"models":[legacy]}), model));
            assert!(allowed(&json!({"models":[current]}), model));
        }
        for account in [json!({}), json!({"models":["4_hydrogen", "4_carbon"]})] {
            assert!(!allowed(&account, "helium"));
            assert!(allowed(&account, "carbon"));
        }
        assert_eq!(historical("4_hydrogen"), Some("4_hydrogen"));
        assert_eq!(wire_model("helium", false), None);
        for raw in ["4_hydrogen", "Hydrogen", "4-Hydrogen", "4.Hydrogen"] {
            assert!(retired(raw));
            assert_eq!(resolve(raw), None);
        }
        for raw in ["4_helium", "neon extra", "4_carbon\u{200b}"] {
            assert_eq!(resolve(raw), None);
        }
    }

    #[test]
    fn dotted_aliases_resolve_without_widening_model_access() {
        assert_eq!(resolve(" 4.Carbon "), Some("carbon"));
        assert_eq!(resolve("4.Neon"), Some("neon"));
        assert!(allowed(&json!({"models":["4.Carbon", "4.Neon"]}), "carbon"));
        assert!(!allowed(&json!({"models":["4.Hydrogen"]}), "helium"));
        assert_eq!(resolve("4.Helium"), None);
    }
}
