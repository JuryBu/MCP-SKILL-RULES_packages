use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const TOOL_NAME: &str = "sequentialthinking";
const TOOL_TITLE: &str = "Sequential Thinking";
const DEFAULT_MAX_THOUGHT_HISTORY: usize = 1000;
const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

const TOOL_DESCRIPTION: &str = "A detailed tool for dynamic and reflective problem-solving through thoughts.\n\
Each thought can build on, question, or revise previous insights as understanding deepens.\n\
\n\
When to use this tool:\n\
- Breaking down complex problems into steps\n\
- Planning and design with room for revision\n\
- Analysis that might need course correction\n\
- Problems where the full scope might not be clear initially\n\
- Tasks that need to maintain context over multiple steps\n\
- Situations where irrelevant information needs to be filtered out\n\
\n\
You should:\n\
1. Estimate totalThoughts up front and adjust it up or down as you go; thoughtNumber may exceed it\n\
2. Question or revise earlier thoughts (isRevision with revisesThought), or branch (branchFromThought with branchId)\n\
3. Express uncertainty, and ignore information irrelevant to the current step\n\
4. Generate a solution hypothesis, verify it against the earlier steps, and repeat until satisfied\n\
5. Set nextThoughtNeeded to false only when truly done and a satisfactory answer is reached";

#[derive(Debug, Clone)]
#[allow(dead_code)]
struct ThoughtRecord {
    seq: u64,
    thought: String,
    thought_number: u64,
    total_thoughts: u64,
    next_thought_needed: bool,
    is_revision: Option<bool>,
    revises_thought: Option<u64>,
    branch_from_thought: Option<u64>,
    branch_id: Option<String>,
    needs_more_thoughts: Option<bool>,
}

#[derive(Debug, Default)]
struct State {
    next_seq: u64,
    thought_history: VecDeque<ThoughtRecord>,
    branches: Vec<(String, VecDeque<u64>)>,
}

#[derive(Debug)]
pub struct SequentialThinkingEngine {
    max_thought_history: usize,
    disable_thought_logging: bool,
    state: Mutex<State>,
}

#[derive(Debug)]
struct ParsedThoughtInput {
    thought: String,
    next_thought_needed: bool,
    thought_number: u64,
    total_thoughts: u64,
    is_revision: Option<bool>,
    revises_thought: Option<u64>,
    branch_from_thought: Option<u64>,
    branch_id: Option<String>,
    needs_more_thoughts: Option<bool>,
}

fn read_max_thought_history(env_map: &HashMap<String, String>) -> usize {
    let raw = env_map
        .get("MAX_THOUGHT_HISTORY")
        .map(|s| s.trim())
        .unwrap_or("");
    if raw.is_empty() {
        return DEFAULT_MAX_THOUGHT_HISTORY;
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(val) = raw.parse::<u64>() {
            if val >= 1 && val <= MAX_SAFE_JS_INTEGER {
                if let Ok(as_usize) = usize::try_from(val) {
                    return as_usize;
                }
            }
        }
    }
    eprintln!(
        "MAX_THOUGHT_HISTORY must be a positive integer, got \"{}\"; using {}",
        raw, DEFAULT_MAX_THOUGHT_HISTORY
    );
    DEFAULT_MAX_THOUGHT_HISTORY
}

fn parse_coerced_boolean(value: &Value, field: &str) -> Result<bool, String> {
    match value {
        Value::Bool(b) => Ok(*b),
        Value::String(s) => {
            if s.eq_ignore_ascii_case("true") {
                Ok(true)
            } else if s.eq_ignore_ascii_case("false") {
                Ok(false)
            } else {
                Err(format!(
                    "{}: Expected boolean or \"true\"/\"false\" string, received \"{}\"",
                    field, s
                ))
            }
        }
        other => Err(format!(
            "{}: Expected boolean or \"true\"/\"false\" string, received {}",
            field, other
        )),
    }
}

fn parse_coerced_positive_int(value: &Value, field: &str) -> Result<u64, String> {
    match value {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i >= 1 {
                    return Ok(i as u64);
                }
                return Err(format!(
                    "{}: Expected integer >= 1, received {}",
                    field, i
                ));
            }
            if let Some(u) = n.as_u64() {
                if u >= 1 && u <= MAX_SAFE_JS_INTEGER {
                    return Ok(u);
                }
                return Err(format!(
                    "{}: Expected safe integer >= 1, received {}",
                    field, u
                ));
            }
            if let Some(f) = n.as_f64() {
                if f.is_finite()
                    && f.fract() == 0.0
                    && f >= 1.0
                    && f <= (MAX_SAFE_JS_INTEGER as f64)
                {
                    return Ok(f as u64);
                }
            }
            Err(format!(
                "{}: Expected positive integer >= 1, received {}",
                field, n
            ))
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(format!(
                    "{}: Expected positive integer >= 1, received empty string",
                    field
                ));
            }
            if let Ok(i) = trimmed.parse::<i64>() {
                if i >= 1 && (i as u64) <= MAX_SAFE_JS_INTEGER {
                    return Ok(i as u64);
                }
                return Err(format!(
                    "{}: Expected integer >= 1, received \"{}\"",
                    field, s
                ));
            }
            if let Ok(f) = trimmed.parse::<f64>() {
                if f.is_finite()
                    && f.fract() == 0.0
                    && f >= 1.0
                    && f <= (MAX_SAFE_JS_INTEGER as f64)
                {
                    return Ok(f as u64);
                }
            }
            Err(format!(
                "{}: Expected positive integer >= 1, received \"{}\"",
                field, s
            ))
        }
        other => Err(format!(
            "{}: Expected positive integer >= 1, received {}",
            field, other
        )),
    }
}

fn parse_thought_input(args: &Map<String, Value>) -> Result<ParsedThoughtInput, String> {
    let thought = match args.get("thought") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => {
            return Err(format!("thought: Expected string, received {}", other));
        }
        None => return Err("thought: Required field is missing".to_string()),
    };

    let next_thought_needed = match args.get("nextThoughtNeeded") {
        Some(v) => parse_coerced_boolean(v, "nextThoughtNeeded")?,
        None => return Err("nextThoughtNeeded: Required field is missing".to_string()),
    };

    let thought_number = match args.get("thoughtNumber") {
        Some(v) => parse_coerced_positive_int(v, "thoughtNumber")?,
        None => return Err("thoughtNumber: Required field is missing".to_string()),
    };

    let total_thoughts = match args.get("totalThoughts") {
        Some(v) => parse_coerced_positive_int(v, "totalThoughts")?,
        None => return Err("totalThoughts: Required field is missing".to_string()),
    };

    let is_revision = match args.get("isRevision") {
        Some(v) => Some(parse_coerced_boolean(v, "isRevision")?),
        None => None,
    };

    let revises_thought = match args.get("revisesThought") {
        Some(v) => Some(parse_coerced_positive_int(v, "revisesThought")?),
        None => None,
    };

    let branch_from_thought = match args.get("branchFromThought") {
        Some(v) => Some(parse_coerced_positive_int(v, "branchFromThought")?),
        None => None,
    };

    let branch_id = match args.get("branchId") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(other) => {
            return Err(format!("branchId: Expected string, received {}", other));
        }
        None => None,
    };

    let needs_more_thoughts = match args.get("needsMoreThoughts") {
        Some(v) => Some(parse_coerced_boolean(v, "needsMoreThoughts")?),
        None => None,
    };

    Ok(ParsedThoughtInput {
        thought,
        next_thought_needed,
        thought_number,
        total_thoughts,
        is_revision,
        revises_thought,
        branch_from_thought,
        branch_id,
        needs_more_thoughts,
    })
}

fn validation_error_result(message: String) -> Value {
    let payload = json!({
        "error": message,
        "status": "failed",
    });
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
    json!({
        "isError": true,
        "content": [
            {
                "type": "text",
                "text": text,
            }
        ],
    })
}

impl SequentialThinkingEngine {
    pub fn new(env_map: &HashMap<String, String>) -> Self {
        let max_thought_history = read_max_thought_history(env_map);
        let disable_thought_logging = env_map
            .get("DISABLE_THOUGHT_LOGGING")
            .map(|s| s.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        Self {
            max_thought_history,
            disable_thought_logging,
            state: Mutex::new(State::default()),
        }
    }

    pub fn tools_list(&self) -> Value {
        json!({
            "tools": [
                {
                    "name": TOOL_NAME,
                    "title": TOOL_TITLE,
                    "description": TOOL_DESCRIPTION,
                    "annotations": {
                        "readOnlyHint": false,
                        "destructiveHint": false,
                        "idempotentHint": false,
                        "openWorldHint": false,
                    },
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "thought": {
                                "type": "string",
                                "description": "Your current thinking step",
                            },
                            "nextThoughtNeeded": {
                                "anyOf": [
                                    { "type": "boolean" },
                                    { "type": "string" }
                                ],
                                "description": "Whether another thought step is needed",
                            },
                            "thoughtNumber": {
                                "type": "integer",
                                "minimum": 1,
                                "description": "Current thought number (numeric value, e.g., 1, 2, 3)",
                            },
                            "totalThoughts": {
                                "type": "integer",
                                "minimum": 1,
                                "description": "Estimated total thoughts needed (numeric value, e.g., 5, 10)",
                            },
                            "isRevision": {
                                "anyOf": [
                                    { "type": "boolean" },
                                    { "type": "string" }
                                ],
                                "description": "Whether this revises previous thinking",
                            },
                            "revisesThought": {
                                "type": "integer",
                                "minimum": 1,
                                "description": "Which thought is being reconsidered",
                            },
                            "branchFromThought": {
                                "type": "integer",
                                "minimum": 1,
                                "description": "Branching point thought number",
                            },
                            "branchId": {
                                "type": "string",
                                "description": "Branch identifier",
                            },
                            "needsMoreThoughts": {
                                "anyOf": [
                                    { "type": "boolean" },
                                    { "type": "string" }
                                ],
                                "description": "If more thoughts are needed",
                            },
                        },
                        "required": [
                            "thought",
                            "nextThoughtNeeded",
                            "thoughtNumber",
                            "totalThoughts"
                        ],
                    },
                    "outputSchema": {
                        "type": "object",
                        "properties": {
                            "thoughtNumber": { "type": "number" },
                            "totalThoughts": { "type": "number" },
                            "nextThoughtNeeded": { "type": "boolean" },
                            "branches": {
                                "type": "array",
                                "items": { "type": "string" },
                            },
                            "thoughtHistoryLength": { "type": "number" },
                        },
                        "required": [
                            "thoughtNumber",
                            "totalThoughts",
                            "nextThoughtNeeded",
                            "branches",
                            "thoughtHistoryLength"
                        ],
                    },
                }
            ]
        })
    }

    pub fn reset(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.next_seq = 0;
        state.thought_history.clear();
        state.branches.clear();
    }

    pub fn call_tool(&self, params: &Value) -> Result<Value, (i64, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("");
        if name != TOOL_NAME {
            return Err((-32602, format!("Unknown tool: {}", name)));
        }

        let empty_map = Map::new();
        let args = match params.get("arguments") {
            Some(Value::Object(map)) => map,
            None | Some(Value::Null) => &empty_map,
            Some(other) => {
                return Ok(validation_error_result(format!(
                    "arguments: Expected object, received {}",
                    other
                )));
            }
        };

        let mut parsed = match parse_thought_input(args) {
            Ok(p) => p,
            Err(err_msg) => return Ok(validation_error_result(err_msg)),
        };

        if parsed.thought_number > parsed.total_thoughts {
            parsed.total_thoughts = parsed.thought_number;
        }

        if !self.disable_thought_logging {
            let prefix = if parsed.is_revision == Some(true) {
                "Revision"
            } else if parsed.branch_from_thought.is_some() {
                "Branch"
            } else {
                "Thought"
            };
            eprintln!(
                "[sequential-thinking] {} {}/{}",
                prefix, parsed.thought_number, parsed.total_thoughts
            );
        }

        let payload = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.next_seq = state.next_seq.saturating_add(1);
            let seq = state.next_seq;

            let branch_key = match (parsed.branch_from_thought, parsed.branch_id.as_deref()) {
                (Some(bf), Some(bid)) if bf >= 1 && !bid.is_empty() => Some(bid.to_string()),
                _ => None,
            };

            let record = ThoughtRecord {
                seq,
                thought: parsed.thought,
                thought_number: parsed.thought_number,
                total_thoughts: parsed.total_thoughts,
                next_thought_needed: parsed.next_thought_needed,
                is_revision: parsed.is_revision,
                revises_thought: parsed.revises_thought,
                branch_from_thought: parsed.branch_from_thought,
                branch_id: parsed.branch_id,
                needs_more_thoughts: parsed.needs_more_thoughts,
            };

            state.thought_history.push_back(record);

            if let Some(ref bid) = branch_key {
                if let Some((_, seqs)) = state.branches.iter_mut().find(|(k, _)| k == bid) {
                    seqs.push_back(seq);
                } else {
                    let mut seqs = VecDeque::new();
                    seqs.push_back(seq);
                    state.branches.push((bid.clone(), seqs));
                }
            }

            while state.thought_history.len() > self.max_thought_history {
                if let Some(oldest) = state.thought_history.pop_front() {
                    if let (Some(bf), Some(bid)) =
                        (oldest.branch_from_thought, oldest.branch_id.as_deref())
                    {
                        if bf >= 1 && !bid.is_empty() {
                            if let Some(idx) = state.branches.iter().position(|(k, _)| k == bid) {
                                let seqs = &mut state.branches[idx].1;
                                if seqs.front() == Some(&oldest.seq) {
                                    seqs.pop_front();
                                } else {
                                    seqs.retain(|&s| s != oldest.seq);
                                }
                                if seqs.is_empty() {
                                    state.branches.remove(idx);
                                }
                            }
                        }
                    }
                }
            }

            let branches: Vec<String> = state.branches.iter().map(|(k, _)| k.clone()).collect();
            json!({
                "thoughtNumber": parsed.thought_number,
                "totalThoughts": parsed.total_thoughts,
                "nextThoughtNeeded": parsed.next_thought_needed,
                "branches": branches,
                "thoughtHistoryLength": state.thought_history.len(),
            })
        };

        let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
        Ok(json!({
            "content": [
                {
                    "type": "text",
                    "text": text,
                }
            ],
            "structuredContent": payload,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn silent_env(extra: &[(&str, &str)]) -> HashMap<String, String> {
        let mut map = HashMap::new();
        map.insert("DISABLE_THOUGHT_LOGGING".to_string(), "true".to_string());
        for (k, v) in extra {
            map.insert((*k).to_string(), (*v).to_string());
        }
        map
    }

    #[test]
    fn tools_list_exposes_exact_schema_and_annotations() {
        let engine = SequentialThinkingEngine::new(&silent_env(&[]));
        let list = engine.tools_list();
        let tools = list["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 1);
        let tool = &tools[0];
        assert_eq!(tool["name"], "sequentialthinking");
        assert_eq!(tool["title"], "Sequential Thinking");
        assert!(tool["description"]
            .as_str()
            .unwrap()
            .contains("dynamic and reflective problem-solving"));
        assert_eq!(tool["annotations"]["readOnlyHint"], false);
        assert_eq!(tool["annotations"]["destructiveHint"], false);
        assert_eq!(tool["annotations"]["idempotentHint"], false);
        assert_eq!(tool["annotations"]["openWorldHint"], false);

        let required = tool["inputSchema"]["required"].as_array().unwrap();
        let req_names: Vec<&str> = required.iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(
            req_names,
            vec![
                "thought",
                "nextThoughtNeeded",
                "thoughtNumber",
                "totalThoughts"
            ]
        );
        for prop in [
            "thought",
            "nextThoughtNeeded",
            "thoughtNumber",
            "totalThoughts",
            "isRevision",
            "revisesThought",
            "branchFromThought",
            "branchId",
            "needsMoreThoughts",
        ] {
            assert!(
                tool["inputSchema"]["properties"].get(prop).is_some(),
                "missing inputSchema property {}",
                prop
            );
        }
        for out_prop in [
            "thoughtNumber",
            "totalThoughts",
            "nextThoughtNeeded",
            "branches",
            "thoughtHistoryLength",
        ] {
            assert!(
                tool["outputSchema"]["properties"].get(out_prop).is_some(),
                "missing outputSchema property {}",
                out_prop
            );
        }
    }

    #[test]
    fn unknown_tool_returns_invalid_params_error() {
        let engine = SequentialThinkingEngine::new(&silent_env(&[]));
        let err = engine
            .call_tool(&json!({ "name": "other_tool", "arguments": {} }))
            .unwrap_err();
        assert_eq!(err.0, -32602);
        assert_eq!(err.1, "Unknown tool: other_tool");
    }

    #[test]
    fn coerced_boolean_and_positive_int_parsing() {
        let engine = SequentialThinkingEngine::new(&silent_env(&[]));

        let res = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Step 1",
                    "nextThoughtNeeded": "FALSE",
                    "thoughtNumber": " 2 ",
                    "totalThoughts": 3.0,
                    "isRevision": "True",
                    "revisesThought": "1",
                    "needsMoreThoughts": "false"
                }
            }))
            .unwrap();
        assert!(res.get("isError").is_none());
        assert_eq!(res["structuredContent"]["thoughtNumber"], 2);
        assert_eq!(res["structuredContent"]["totalThoughts"], 3);
        assert_eq!(res["structuredContent"]["nextThoughtNeeded"], false);
        assert_eq!(res["structuredContent"]["thoughtHistoryLength"], 1);
        let parsed_text: Value =
            serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(parsed_text, res["structuredContent"]);

        // Invalid boolean string must fail with isError: true and not mutate state
        let bad_bool = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Bad bool",
                    "nextThoughtNeeded": "yes",
                    "thoughtNumber": 1,
                    "totalThoughts": 2
                }
            }))
            .unwrap();
        assert_eq!(bad_bool["isError"], true);

        // Non-positive or fractional integers must fail with isError: true
        for bad_num in [json!(0), json!(-1), json!("0"), json!(1.5), json!("1.5"), json!("abc"), json!(true)] {
            let bad = engine
                .call_tool(&json!({
                    "name": "sequentialthinking",
                    "arguments": {
                        "thought": "Bad num",
                        "nextThoughtNeeded": true,
                        "thoughtNumber": bad_num,
                        "totalThoughts": 2
                    }
                }))
                .unwrap();
            assert_eq!(bad["isError"], true);
        }

        // Verify state history length did not grow after validation errors
        let next = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Step 2",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 2,
                    "totalThoughts": 3
                }
            }))
            .unwrap();
        assert_eq!(next["structuredContent"]["thoughtHistoryLength"], 2);
    }

    #[test]
    fn thought_number_exceeding_total_thoughts_auto_raises_total() {
        let engine = SequentialThinkingEngine::new(&silent_env(&[]));
        let res = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Beyond initial estimate",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 7,
                    "totalThoughts": 5
                }
            }))
            .unwrap();
        assert_eq!(res["structuredContent"]["thoughtNumber"], 7);
        assert_eq!(res["structuredContent"]["totalThoughts"], 7);
    }

    #[test]
    fn branches_insertion_order_and_eviction_by_unique_seq() {
        let engine = SequentialThinkingEngine::new(&silent_env(&[("MAX_THOUGHT_HISTORY", "3")]));

        // seq 1 -> branch-a (thoughtNumber=1)
        let r1 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "A1",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 1,
                    "totalThoughts": 5,
                    "branchFromThought": 1,
                    "branchId": "branch-a"
                }
            }))
            .unwrap();
        assert_eq!(r1["structuredContent"]["branches"], json!(["branch-a"]));

        // seq 2 -> branch-b (thoughtNumber=1)
        let r2 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "B1",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 1,
                    "totalThoughts": 5,
                    "branchFromThought": 1,
                    "branchId": "branch-b"
                }
            }))
            .unwrap();
        assert_eq!(
            r2["structuredContent"]["branches"],
            json!(["branch-a", "branch-b"])
        );

        // seq 3 -> branch-a again (same thoughtNumber=1 to verify unique seq eviction)
        let r3 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "A2",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 1,
                    "totalThoughts": 5,
                    "branchFromThought": 1,
                    "branchId": "branch-a"
                }
            }))
            .unwrap();
        assert_eq!(
            r3["structuredContent"]["branches"],
            json!(["branch-a", "branch-b"])
        );
        assert_eq!(r3["structuredContent"]["thoughtHistoryLength"], 3);

        // seq 4 -> plain thought; evicts seq 1 (branch-a still has seq 3!)
        let r4 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Main",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 2,
                    "totalThoughts": 5
                }
            }))
            .unwrap();
        assert_eq!(r4["structuredContent"]["thoughtHistoryLength"], 3);
        assert_eq!(
            r4["structuredContent"]["branches"],
            json!(["branch-a", "branch-b"])
        );

        // seq 5 -> empty branchId should not create branch; evicts seq 2 (branch-b becomes empty and is removed)
        let r5 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Empty branch id",
                    "nextThoughtNeeded": true,
                    "thoughtNumber": 3,
                    "totalThoughts": 5,
                    "branchFromThought": 1,
                    "branchId": ""
                }
            }))
            .unwrap();
        assert_eq!(r5["structuredContent"]["thoughtHistoryLength"], 3);
        assert_eq!(r5["structuredContent"]["branches"], json!(["branch-a"]));

        // seq 6 -> evicts seq 3 (branch-a becomes empty and is removed)
        let r6 = engine
            .call_tool(&json!({
                "name": "sequentialthinking",
                "arguments": {
                    "thought": "Flush",
                    "nextThoughtNeeded": false,
                    "thoughtNumber": 4,
                    "totalThoughts": 5
                }
            }))
            .unwrap();
        assert_eq!(r6["structuredContent"]["branches"], json!([]));
        assert_eq!(r6["structuredContent"]["thoughtHistoryLength"], 3);
    }

    #[test]
    fn invalid_max_thought_history_falls_back_to_default() {
        for bad in ["0", "-10", "abc", "12.5", ""] {
            let env = silent_env(&[("MAX_THOUGHT_HISTORY", bad)]);
            assert_eq!(read_max_thought_history(&env), DEFAULT_MAX_THOUGHT_HISTORY);
        }
        let env = silent_env(&[("MAX_THOUGHT_HISTORY", " 42 ")]);
        assert_eq!(read_max_thought_history(&env), 42);
    }

    #[test]
    fn engine_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<SequentialThinkingEngine>();
    }
}
