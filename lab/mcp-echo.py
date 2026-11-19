from fastapi import FastAPI, Request, Response, HTTPException
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
import uuid
import json
from typing import Any, Dict

app = FastAPI(title="MCP Echo Server (JSON-RPC over HTTP)")

# CORS opcional (se for testar no browser)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- Catálogo simples (tool + prompt) ---

ECHO_INPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "text": {"type": "string", "description": "Texto a ser ecoado"}
    },
    "required": ["text"]
}

TOOLS = [
    {
        "name": "echo",
        "description": "Retorna exatamente o texto recebido.",
        "inputSchema": ECHO_INPUT_SCHEMA,
        "outputSchema": {
            "type": "object",
            "properties": {"result": {"type": "string"}},
            "required": ["result"]
        }
    }
]

PROMPTS = [
    {
        "name": "echo_prompt",
        "description": "Prompt que ecoa o texto (demonstração).",
        "arguments": ECHO_INPUT_SCHEMA,
    }
]

# --- Store simples de sessões (opcional) ---

_sessions: Dict[str, Dict[str, Any]] = {}

def get_or_create_session(session_id: str | None) -> str:
    if session_id and session_id in _sessions:
        return session_id
    new_id = session_id or str(uuid.uuid4())
    _sessions.setdefault(new_id, {"created": True})
    return new_id

# --- Utilitários JSON-RPC ---

def rpc_error(id_value, code: int, message: str):
    return {"jsonrpc": "2.0", "id": id_value, "error": {"code": code, "message": message}}

def rpc_result(id_value, result: Any):
    return {"jsonrpc": "2.0", "id": id_value, "result": result}

def ensure_jsonrpc(payload: dict):
    if payload.get("jsonrpc") != "2.0":
        raise HTTPException(status_code=400, detail="Invalid JSON-RPC version (expected 2.0)")
    if "id" not in payload:
        raise HTTPException(status_code=400, detail="Missing id")
    if "method" not in payload:
        raise HTTPException(status_code=400, detail="Missing method")

# --- Execução da tool echo ---

def run_tool_echo(arguments: dict) -> dict:
    text = arguments.get("text", "")
    return {"result": text}

# --- Handlers dos métodos MCP ---

def handle_initialize(params: dict) -> dict:
    # Você pode validar protocolVersion, capabilities, clientInfo se quiser
    # Aqui devolvemos um shape mínimo plausível
    return {
        "protocolVersion": params.get("protocolVersion", "2025-06-18"),
        "capabilities": {
            # listar capabilities expostas; não precisamos expor tudo
            "tools": {},
            "prompts": {}
        },
        "serverInfo": {
            "name": "mcp-echo-server",
            "version": "1.0.0"
        }
    }

def handle_tools_list(params: dict) -> dict:
    # Suporta paginação simples via cursor? Aqui não; devolve tudo
    return {"tools": TOOLS}

def handle_prompts_list(params: dict) -> dict:
    return {"prompts": PROMPTS}

def handle_tools_call(params: dict) -> dict:
    name = params.get("name") or params.get("tool_name")  # tolerante ao nome do campo
    arguments = params.get("arguments", {}) or params.get("args", {})
    if name == "echo":
        return run_tool_echo(arguments)
    raise HTTPException(status_code=400, detail=f"Tool not found: {name}")

# --- Endpoint MCP “canônico” (HTTP Streamable sem SSE, só JSON) ---

@app.post("/messages")
async def messages(req: Request):
    try:
        payload = await req.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")

    ensure_jsonrpc(payload)
    method = payload["method"]
    params = payload.get("params", {}) or {}
    # pega session id do header ou do corpo (tolerante)
    hdr_sess = req.headers.get("mcp-session-id") or req.headers.get("Mcp-Session-Id")
    body_sess = payload.get("mcp_session_id")
    session_id = get_or_create_session(hdr_sess or body_sess)

    # MCP-Protocol-Version (opcional no servidor; você pode checar se quiser)
    # protocol_version = req.headers.get("MCP-Protocol-Version")

    try:
        if method == "initialize":
            result = handle_initialize(params)
        elif method == "tools/list":
            result = handle_tools_list(params)
        elif method == "prompts/list":
            result = handle_prompts_list(params)
        elif method == "tools/call":
            result = handle_tools_call(params)
        else:
            # método não suportado
            return JSONResponse(
                rpc_error(payload["id"], -32601, f"Method not found: {method}"),
                headers={"Mcp-Session-Id": session_id},
            )

        return JSONResponse(
            rpc_result(payload["id"], result),
            headers={"Mcp-Session-Id": session_id, "Content-Type": "application/json"},
        )
    except HTTPException as he:
        return JSONResponse(
            rpc_error(payload["id"], -32000, he.detail),
            headers={"Mcp-Session-Id": session_id},
            status_code=400,
        )
    except Exception as e:
        return JSONResponse(
            rpc_error(payload["id"], -32000, str(e)),
            headers={"Mcp-Session-Id": session_id},
            status_code=500,
        )

# --- Manifesto HTTP para seu fallback de discovery ---

@app.get("/.well-known/mcp")
def well_known_mcp():
    # “generic-manifest”: seu discovery já entende { tools: [...] }
    # (você pode criar variações: /.well-known/mcp/manifest.json, etc.)
    return {
        "tools": [
            {
                "id": "echo",
                "name": "echo",
                "description": "Retorna exatamente o texto recebido.",
                "input_schema": ECHO_INPUT_SCHEMA,
                "output_schema": {
                    "type": "object",
                    "properties": {"result": {"type": "string"}},
                    "required": ["result"]
                },
                "method": "POST"
            }
        ]
    }

# --- Saúde opcional ---
@app.get("/healthz")
def healthz():
    return {"ok": True}
