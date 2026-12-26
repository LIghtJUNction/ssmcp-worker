// One Wasm instance per shell call or file exchange. Only the Worker adapter performs I/O.
#[allow(dead_code)] // Native handshake constants are also used by the JS adapter.
#[path = "../.wrangler/receiver/compression.rs"]
mod compression;
#[path = "../.wrangler/receiver/routing.rs"]
mod routing;
#[path = "../.wrangler/receiver/shell_program.rs"]
mod shell_program;

use routing::{Route, catalog, qualify, route, tool_error, users_catalog};
use serde_json::{Value, json};
use shell_program::{Program, tool_command};
use std::cell::RefCell;

type Result<T, E = Box<dyn std::error::Error + Send + Sync>> = std::result::Result<T, E>;
const CHUNK_SIZE: usize = 16 * 1024;
const START: &str = "ssmcp-connect-v1";
const USERS_DIR: &str = "/_users";
const PUBLISHERS_DIR: &str = "/_users/me";
const DEFAULT_PUBLISHER: &str = "default";
fn valid_publisher(name: &str) -> bool {
    name.len() <= 64
        && name != DEFAULT_PUBLISHER
        && name != "AGENTS.md"
        && name != "SKILLS.md"
        && name
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

#[derive(Default)]
struct Call {
    buffer: Vec<u8>,
    encoder: compression::Encoder,
    program: Option<Program>,
    command: String,
    host: Option<String>,
    local: String,
}

impl Call {
    fn step(&mut self, mut data: Value) -> Result<Value, &'static str> {
        if data["tool"] == true {
            let mut tool = shell_program::tool();
            tool["description"] = json!(format!(
                "List online devices with ls /_users/me. Use /_users/me/NAME/path to select one. {}",
                tool["description"].as_str().unwrap()
            ));
            tool["description"] = json!(format!(
                "{}\n{}",
                tool["description"].as_str().unwrap(),
                shell_program::HELP
            ));
            return Ok(tool);
        }
        if let Some(mut result) = data.get_mut("result").map(Value::take) {
            if let Some(host) = self.host.take() {
                result = qualify(&host, &self.local, result);
            }
            let Some(program) = &mut self.program else {
                return Ok(json!({"result":result}));
            };
            program.record(&self.command, result)?;
        } else {
            let args = &data["args"];
            self.command = tool_command(args)?.into_owned();
            if data["restricted"] == true {
                return Ok(json!({"command": self.command}));
            }
            if let Some(program) = Program::parse(&self.command)?
                && (program.needs_relay()
                    || ["AGENTS.md", "SKILLS.md", "/_users", "/_skills", "/_shared"]
                        .iter()
                        .any(|path| self.command.contains(path)))
            {
                if program.changes_directory() {
                    return Err("use absolute paths in a multi-device list");
                }
                self.program = Some(program);
            }
        }
        loop {
            if let Some(program) = &mut self.program {
                let Some(next) = program.next_command()? else {
                    return Ok(json!({"result":self.program.take().unwrap().finish()}));
                };
                self.command = next;
            }
            match route(&self.command) {
                Route::Device(host, command) => {
                    self.host = Some(host);
                    self.local = command;
                    return Ok(json!({"host":self.host, "command":self.local}));
                }
                Route::UsersCatalog => {
                    let result = users_catalog();
                    if let Some(program) = &mut self.program {
                        program.record(&self.command, result)?;
                    } else {
                        return Ok(json!({"result":result}));
                    }
                }
                Route::Catalog => {
                    let names = data["names"].as_array().ok_or("missing devices")?;
                    let result = catalog(names.iter().filter_map(Value::as_str).map(str::to_owned));
                    if let Some(program) = &mut self.program {
                        program.record(&self.command, result)?;
                    } else {
                        return Ok(json!({"result":result}));
                    }
                }
                Route::Local { root_listing } => {
                    return Ok(json!({"command":self.command,"root":root_listing}));
                }
            }
        }
    }
}

thread_local! { static CALL: RefCell<Call> = RefCell::default(); }

#[unsafe(no_mangle)]
pub extern "C" fn buffer(len: usize) -> *mut u8 {
    CALL.with_borrow_mut(|call| {
        call.buffer.resize(len, 0);
        call.buffer.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn step() -> usize {
    CALL.with_borrow_mut(|call| {
        let value = serde_json::from_slice(&call.buffer)
            .map_err(|_| "invalid shell arguments")
            .and_then(|data| call.step(data))
            .unwrap_or_else(|e| json!({"result": tool_error(e)}));
        call.buffer = value.to_string().into_bytes();
        call.buffer.len()
    })
}

// Transfer frames are binary, never serialized as shell JSON. Zero reports an
// invalid block. The WebSocket adapter handles the empty FIN separately.
#[unsafe(no_mangle)]
pub extern "C" fn transfer_block(encode: bool) -> usize {
    CALL.with_borrow_mut(|call| {
        let codec = compression::Codec::Lz4;
        let frame = &call.buffer;
        let limit = if encode { codec.capacity() } else { CHUNK_SIZE };
        if frame.is_empty() || frame.len() > limit {
            return 0;
        }
        let result = if encode {
            call.encoder.encode(codec, frame)
        } else {
            codec.decode(frame, &mut Vec::new()).map(<[u8]>::to_vec)
        };
        match result {
            Ok(bytes) => {
                call.buffer = bytes;
                call.buffer.len()
            }
            Err(_) => 0,
        }
    })
}
