import os
import json
import shutil
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
import asyncio
from typing import List

from backend.telegram_client import init_bot, send_message_to_chat, get_dialogs, get_messages, search_users, search_history, send_voice_message, send_sticker, set_update_callback, handle_audio_chunk, request_telegram_call, answer_telegram_call, hangup_telegram_call

app = FastAPI(title="Telegram Web Demo API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class ConnectionManager:
    def __init__(self):
        self.active_connections: List[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        self.active_connections.remove(websocket)

    async def broadcast(self, message: str):
        for connection in list(self.active_connections):
            try:
                await connection.send_text(message)
            except Exception as e:
                print(f"WS Broadcast warning: dropped connection ({e})")
                try:
                    self.active_connections.remove(connection)
                except ValueError:
                    pass

manager = ConnectionManager()

@app.on_event("startup")
async def startup_event():
    print("Starting up Telegram integration...")
    set_update_callback(manager.broadcast)
    asyncio.create_task(init_bot())

@app.post("/api/send")
async def send_message_ep(payload: dict):
    chat_id = payload.get("chat_id")
    text = payload.get("text")
    if chat_id and text:
        if chat_id != "demo":
            await send_message_to_chat(chat_id, text)
        print(f"Would send text '{text}' to '{chat_id}'")
        return {"status": "success", "sent": text}
    return {"status": "error", "message": "Invalid payload"}

@app.get("/api/dialogs")
async def api_dialogs():
    dialogs = await get_dialogs()
    return {"status": "success", "dialogs": dialogs}

@app.get("/api/messages")
async def api_messages(chat: str):
    msgs = await get_messages(chat)
    return {"status": "success", "messages": msgs}

@app.get("/api/search_users")
async def api_search_users(q: str):
    users = await search_users(q)
    return {"status": "success", "users": users}

@app.get("/api/search_history")
async def api_search_history(chat_id: str, q: str):
    msgs = await search_history(chat_id, q)
    return {"status": "success", "messages": msgs}

@app.post("/api/upload_voice")
async def api_upload_voice(chat_id: str = Form(...), voice_file: UploadFile = File(...)):
    if chat_id != "demo":
        file_path = f"temp_voice_{chat_id}.ogg"
        with open(file_path, "wb") as buffer:
            shutil.copyfileobj(voice_file.file, buffer)
        
        await send_voice_message(chat_id, file_path)
        if os.path.exists(file_path):
            os.remove(file_path)
    return {"status": "success"}

@app.post("/api/send_sticker")
async def api_send_sticker(payload: dict):
    chat_id = payload.get("chat_id")
    sticker_id = payload.get("sticker_id")
    if chat_id and sticker_id:
        if chat_id != "demo":
            await send_sticker(chat_id, sticker_id)
        return {"status": "success"}
    return {"status": "error"}

@app.post("/api/call")
async def api_call(payload: dict):
    chat_id = payload.get("chat_id")
    if chat_id and chat_id != "demo":
        success, msg = await request_telegram_call(chat_id)
        return {"status": "success" if success else "error", "message": msg}
    return {"status": "error", "message": "Invalid target"}

@app.post("/api/answer_call")
async def api_answer_call(payload: dict):
    chat_id = payload.get("chat_id")
    if chat_id:
        success, msg = await answer_telegram_call(chat_id)
        return {"status": "success" if success else "error", "message": msg}
    return {"status": "error", "message": "Invalid target"}

@app.post("/api/hangup_call")
async def api_hangup_call(payload: dict):
    chat_id = payload.get("chat_id")
    success, msg = await hangup_telegram_call(chat_id)
    return {"status": "success" if success else "error", "message": msg}

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            try:
                msg = json.loads(data)
            except json.JSONDecodeError:
                print(f"WS Warning: Received non-JSON data (length {len(data)})")
                continue

            if msg.get("type") == "audio-chunk":
                await handle_audio_chunk(msg.get("data"))
                continue
            
            if msg.get("type") == "call-reject":
                await hangup_telegram_call(msg.get("chat_id"))

            # Broadcast other message types (WebRTC signaling, etc.)
            await manager.broadcast(data)
    except WebSocketDisconnect:
        manager.disconnect(websocket)

# Mount frontend
frontend_path = os.path.join(os.path.dirname(__file__), "..", "frontend")
os.makedirs(frontend_path, exist_ok=True)
app.mount("/static", StaticFiles(directory=frontend_path), name="static")

@app.get("/")
def index():
    return FileResponse(os.path.join(frontend_path, "index.html"))
