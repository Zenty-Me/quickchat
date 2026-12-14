use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const ANTHROPIC_VERSION: &str = "2023-06-01";
const ANTHROPIC_MAX_TOKENS: u32 = 2048;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    OpenAi,
    Anthropic,
    Gemini,
}

impl Default for Protocol {
    fn default() -> Self {
        Protocol::OpenAi
    }
}

pub enum Delta {
    Text(String),
    Done,
    Fail(String),
    Skip,
}

pub fn endpoint(p: Protocol, base: &str, model: &str) -> String {
    let base = base.trim_end_matches('/');
    match p {
        Protocol::OpenAi => format!("{base}/chat/completions"),
        Protocol::Anthropic => format!("{base}/messages"),
        Protocol::Gemini => format!("{base}/models/{model}:streamGenerateContent?alt=sse"),
    }
}

pub fn models_endpoint(_p: Protocol, base: &str) -> String {
    format!("{}/models", base.trim_end_matches('/'))
}

fn system_text(messages: &[Value]) -> String {
    messages
        .iter()
        .filter(|m| m["role"] == "system")
        .filter_map(|m| m["content"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn split_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some((mime, data))
}

fn msg_images(m: &Value) -> Vec<&str> {
    m["images"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// `thinking` 为空表示不发送任何思考参数（跟随服务商默认），其余值按协议下发：
/// OpenAI 系直接作为 `reasoning_effort`（none/low/medium/…）；Anthropic 与 Gemini 只认 "off"。
pub fn build_body(p: Protocol, model: &str, messages: &[Value], stream: bool, thinking: &str) -> Value {
    match p {
        Protocol::OpenAi => {
            let msgs: Vec<Value> = messages
                .iter()
                .map(|m| {
                    let imgs = msg_images(m);
                    if imgs.is_empty() {
                        return json!({ "role": m["role"], "content": m["content"] });
                    }
                    let mut parts = Vec::new();
                    let text = m["content"].as_str().unwrap_or_default();
                    if !text.is_empty() {
                        parts.push(json!({ "type": "text", "text": text }));
                    }
                    for url in imgs {
                        parts.push(json!({ "type": "image_url", "image_url": { "url": url } }));
                    }
                    json!({ "role": m["role"], "content": parts })
                })
                .collect();
            let mut body = json!({ "model": model, "messages": msgs, "stream": stream });
            if !thinking.is_empty() {
                body["reasoning_effort"] = json!(thinking);
            }
            body
        }
        Protocol::Anthropic => {
            let system = system_text(messages);
            let msgs: Vec<Value> = messages
                .iter()
                .filter(|m| m["role"] != "system")
                .map(|m| {
                    let imgs = msg_images(m);
                    if imgs.is_empty() {
                        return json!({ "role": m["role"], "content": m["content"] });
                    }
                    let mut parts = Vec::new();
                    for url in imgs {
                        if let Some((mime, data)) = split_data_url(url) {
                            parts.push(json!({
                                "type": "image",
                                "source": { "type": "base64", "media_type": mime, "data": data }
                            }));
                        }
                    }
                    let text = m["content"].as_str().unwrap_or_default();
                    if !text.is_empty() {
                        parts.push(json!({ "type": "text", "text": text }));
                    }
                    json!({ "role": m["role"], "content": parts })
                })
                .collect();
            let mut body = json!({
                "model": model,
                "max_tokens": ANTHROPIC_MAX_TOKENS,
                "messages": msgs,
                "stream": stream,
            });
            if !system.is_empty() {
                body["system"] = json!(system);
            }
            if thinking == "off" {
                // 关闭 extended thinking；{"type":"enabled"} 在 Claude 4.7+ 已弃用，只能关不能开
                body["thinking"] = json!({ "type": "disabled" });
            }
            body
        }
        Protocol::Gemini => {
            let system = system_text(messages);
            let mut contents: Vec<Value> = Vec::new();
            for m in messages.iter().filter(|m| m["role"] != "system") {
                let role = if m["role"] == "assistant" { "model" } else { "user" };
                let text = m["content"].as_str().unwrap_or_default();
                let imgs = msg_images(m);
                let mut parts: Vec<Value> = Vec::new();
                if !text.is_empty() || imgs.is_empty() {
                    parts.push(json!({ "text": text }));
                }
                for url in imgs {
                    if let Some((mime, data)) = split_data_url(url) {
                        parts.push(json!({ "inlineData": { "mimeType": mime, "data": data } }));
                    }
                }
                match contents.last_mut() {
                    // Gemini 要求 user/model 交替，相邻同角色必须合并
                    Some(last) if last["role"] == role => {
                        let arr = last["parts"].as_array_mut().unwrap();
                        if arr.len() == 1
                            && parts.len() == 1
                            && arr[0].get("text").is_some()
                            && parts[0].get("text").is_some()
                        {
                            let prev = arr[0]["text"].as_str().unwrap_or_default();
                            arr[0] = json!({ "text": format!("{prev}\n{text}") });
                        } else {
                            arr.extend(parts);
                        }
                    }
                    _ => contents.push(json!({ "role": role, "parts": parts })),
                }
            }
            let mut body = json!({ "contents": contents });
            if !system.is_empty() {
                body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
            }
            if thinking == "off" {
                body["generationConfig"] = json!({ "thinkingConfig": { "thinkingBudget": 0 } });
            }
            body
        }
    }
}

/// 「自动」档：按问题形态估一次思考强度。短问题、无分析/代码特征就压到最低档，
/// 其余交给服务商默认。判据是粗估，宁可多花时间也不让难题降智。
pub fn auto_effort(p: Protocol, prompt: &str, ctx_chars: usize) -> String {
    let heavy = prompt.chars().count() + ctx_chars > 600
        || prompt.contains("```")
        || ["分析", "为什么", "原理", "设计", "优化", "证明", "推导", "对比", "重构", "实现", "排查", "debug", "架构"]
            .iter()
            .any(|k| prompt.contains(k));
    if heavy {
        // Anthropic / Gemini 没有中间档，只能不干预
        if p == Protocol::OpenAi { "medium".into() } else { String::new() }
    } else if p == Protocol::OpenAi {
        "low".into()
    } else {
        "off".into()
    }
}

pub fn auth(p: Protocol, req: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    match p {
        Protocol::OpenAi => req.bearer_auth(key),
        Protocol::Anthropic => req
            .header("x-api-key", key)
            .header("anthropic-version", ANTHROPIC_VERSION),
        Protocol::Gemini => req.header("x-goog-api-key", key),
    }
}

pub fn parse_line(p: Protocol, line: &str) -> Delta {
    let Some(data) = line.trim().strip_prefix("data:") else {
        return Delta::Skip;
    };
    let data = data.trim();
    if data.is_empty() {
        return Delta::Skip;
    }
    if data == "[DONE]" {
        return Delta::Done;
    }
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return Delta::Skip;
    };
    match p {
        Protocol::OpenAi => v["choices"][0]["delta"]["content"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| Delta::Text(s.to_string()))
            .unwrap_or(Delta::Skip),
        Protocol::Anthropic => match v["type"].as_str() {
            Some("content_block_delta") => v["delta"]["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| Delta::Text(s.to_string()))
                .unwrap_or(Delta::Skip),
            Some("message_stop") => Delta::Done,
            Some("error") => Delta::Fail(
                v["error"]["message"]
                    .as_str()
                    .unwrap_or("上游返回错误")
                    .to_string(),
            ),
            _ => Delta::Skip,
        },
        Protocol::Gemini => {
            let text: String = v["candidates"][0]["content"]["parts"]
                .as_array()
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|x| x["text"].as_str())
                        .collect::<String>()
                })
                .unwrap_or_default();
            if !text.is_empty() {
                Delta::Text(text)
            } else if v["candidates"][0]["finishReason"].is_string() {
                Delta::Done
            } else {
                Delta::Skip
            }
        }
    }
}

pub fn parse_models(p: Protocol, v: &Value) -> Vec<String> {
    let arr = match p {
        Protocol::Gemini => v["models"].as_array(),
        _ => v["data"].as_array(),
    };
    let Some(arr) = arr else {
        return Vec::new();
    };
    let mut out: Vec<String> = arr
        .iter()
        .filter_map(|m| match p {
            Protocol::Gemini => {
                let name = m["name"].as_str()?;
                Some(name.strip_prefix("models/").unwrap_or(name).to_string())
            }
            _ => m["id"].as_str().map(str::to_string),
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_images_per_protocol() {
        let img = "data:image/png;base64,iVBORw0KGgo=";
        let msgs = vec![json!({"role":"user","content":"看图","images":[img]})];

        let oa = build_body(Protocol::OpenAi, "m", &msgs, true, "");
        let oa_parts = oa["messages"][0]["content"].as_array().unwrap();
        assert_eq!(oa_parts.len(), 2);
        assert_eq!(oa_parts[0], json!({"type":"text","text":"看图"}));
        assert_eq!(oa_parts[1], json!({"type":"image_url","image_url":{"url":img}}));

        let an = build_body(Protocol::Anthropic, "c", &msgs, true, "");
        let an_parts = an["messages"][0]["content"].as_array().unwrap();
        assert_eq!(an_parts.len(), 2);
        assert_eq!(an_parts[0]["type"], "image");
        assert_eq!(an_parts[0]["source"]["media_type"], "image/png");
        assert_eq!(an_parts[0]["source"]["data"], "iVBORw0KGgo=");
        assert_eq!(an_parts[1], json!({"type":"text","text":"看图"}));

        let gm = build_body(Protocol::Gemini, "g", &msgs, true, "");
        let gm_parts = gm["contents"][0]["parts"].as_array().unwrap();
        assert_eq!(gm_parts.len(), 2);
        assert_eq!(gm_parts[0], json!({"text":"看图"}));
        assert_eq!(gm_parts[1]["inlineData"]["mimeType"], "image/png");
        assert_eq!(gm_parts[1]["inlineData"]["data"], "iVBORw0KGgo=");

        // 纯图无文字时不发空 text 块
        let img_only = vec![json!({"role":"user","content":"","images":[img]})];
        assert_eq!(build_body(Protocol::OpenAi, "m", &img_only, true, "")["messages"][0]["content"].as_array().unwrap().len(), 1);
        assert_eq!(build_body(Protocol::Anthropic, "c", &img_only, true, "")["messages"][0]["content"].as_array().unwrap().len(), 1);
        assert_eq!(build_body(Protocol::Gemini, "g", &img_only, true, "")["contents"][0]["parts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn sends_thinking_switch_per_protocol() {
        let msgs = vec![json!({"role":"user","content":"hi"})];
        // OpenAI 系用 reasoning_effort 的值本身表达档位（none 会被部分模型拒绝，故默认不发）
        let low = build_body(Protocol::OpenAi, "m", &msgs, true, "low");
        assert_eq!(low["reasoning_effort"], "low");
        let off = build_body(Protocol::Anthropic, "c", &msgs, true, "off");
        assert_eq!(off["thinking"], json!({"type":"disabled"}));
        assert!(build_body(Protocol::Anthropic, "c", &msgs, true, "low")
            .get("thinking")
            .is_none());
        let gem = build_body(Protocol::Gemini, "g", &msgs, true, "off");
        assert_eq!(gem["generationConfig"]["thinkingConfig"]["thinkingBudget"], 0);
    }

    #[test]
    fn auto_effort_tracks_prompt_shape() {
        let short = "1+1=?";
        assert_eq!(auto_effort(Protocol::OpenAi, short, 0), "low");
        assert_eq!(auto_effort(Protocol::Anthropic, short, 0), "off");
        assert_eq!(auto_effort(Protocol::Gemini, short, 0), "off");
        let hard = "帮我分析这段代码为什么死锁";
        assert_eq!(auto_effort(Protocol::OpenAi, hard, 0), "medium");
        assert_eq!(auto_effort(Protocol::Anthropic, hard, 0), "");
        // 长会话里的短追问也要按难问题算
        assert_eq!(auto_effort(Protocol::OpenAi, "第二点展开", 900), "medium");
    }

    #[test]
    fn parses_openai_sse() {
        assert!(matches!(
            parse_line(
                Protocol::OpenAi,
                "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}"
            ),
            Delta::Text(t) if t == "hi"
        ));
        assert!(matches!(
            parse_line(Protocol::OpenAi, "data: [DONE]"),
            Delta::Done
        ));
        assert!(matches!(
            parse_line(Protocol::OpenAi, ": keep-alive"),
            Delta::Skip
        ));
        assert!(matches!(
            parse_line(Protocol::OpenAi, "data: not-json"),
            Delta::Skip
        ));
        assert!(matches!(parse_line(Protocol::OpenAi, ""), Delta::Skip));
    }

    #[test]
    fn builds_openai_body() {
        let msgs = vec![
            json!({"role":"system","content":"sys"}),
            json!({"role":"user","content":"hi"}),
        ];
        let body = build_body(Protocol::OpenAi, "m", &msgs, true, "");
        assert_eq!(body["model"], "m");
        assert_eq!(body["stream"], true);
        assert!(body.get("reasoning_effort").is_none());
        assert_eq!(body["messages"].as_array().unwrap().len(), 2);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(
            endpoint(Protocol::OpenAi, "https://x/v1/", "m"),
            "https://x/v1/chat/completions"
        );
    }

    #[test]
    fn builds_anthropic_body() {
        let msgs = vec![
            json!({"role":"system","content":"sys"}),
            json!({"role":"user","content":"hi"}),
            json!({"role":"assistant","content":"yo"}),
        ];
        let body = build_body(Protocol::Anthropic, "claude", &msgs, true, "");
        assert_eq!(body["system"], "sys");
        assert_eq!(body["max_tokens"], 2048);
        assert!(body.get("thinking").is_none());
        let arr = body["messages"].as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["role"], "user");
        assert_eq!(arr[1]["role"], "assistant");
        assert_eq!(
            endpoint(Protocol::Anthropic, "https://api.anthropic.com/v1", "c"),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn builds_gemini_body() {
        let msgs = vec![
            json!({"role":"system","content":"sys"}),
            json!({"role":"user","content":"a"}),
            json!({"role":"assistant","content":"b"}),
            json!({"role":"user","content":"c"}),
            json!({"role":"user","content":"d"}),
        ];
        let body = build_body(Protocol::Gemini, "gemini-2.0-flash", &msgs, true, "");
        assert!(body.get("generationConfig").is_none());
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "sys");
        let arr = body["contents"].as_array().unwrap();
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[1]["role"], "model");
        assert_eq!(arr[2]["parts"][0]["text"], "c\nd");
        assert_eq!(
            endpoint(Protocol::Gemini, "https://g/v1beta", "gemini-2.0-flash"),
            "https://g/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse"
        );
    }

    #[test]
    fn parses_anthropic_sse() {
        assert!(matches!(
            parse_line(
                Protocol::Anthropic,
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hi\"}}"
            ),
            Delta::Text(t) if t == "hi"
        ));
        assert!(matches!(
            parse_line(Protocol::Anthropic, "data: {\"type\":\"message_stop\"}"),
            Delta::Done
        ));
        assert!(matches!(
            parse_line(
                Protocol::Anthropic,
                "data: {\"type\":\"error\",\"error\":{\"message\":\"overloaded\"}}"
            ),
            Delta::Fail(m) if m == "overloaded"
        ));
    }

    #[test]
    fn parses_gemini_sse() {
        assert!(matches!(
            parse_line(
                Protocol::Gemini,
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}"
            ),
            Delta::Text(t) if t == "hi"
        ));
        assert!(matches!(
            parse_line(
                Protocol::Gemini,
                "data: {\"candidates\":[{\"finishReason\":\"STOP\"}]}"
            ),
            Delta::Done
        ));
    }

    #[test]
    fn parses_model_lists() {
        let openai = json!({"data":[{"id":"b"},{"id":"a"},{"id":"a"}]});
        assert_eq!(parse_models(Protocol::OpenAi, &openai), vec!["a", "b"]);
        let anthropic = json!({"data":[{"id":"claude-x"}]});
        assert_eq!(parse_models(Protocol::Anthropic, &anthropic), vec!["claude-x"]);
        let gemini = json!({"models":[{"name":"models/gemini-pro"},{"name":"models/gemini-flash"}]});
        assert_eq!(
            parse_models(Protocol::Gemini, &gemini),
            vec!["gemini-flash", "gemini-pro"]
        );
        assert!(parse_models(Protocol::OpenAi, &json!({})).is_empty());
    }
}