import os
import asyncio as aio
import logging
import traceback
import base64
import json
import wave
from telethon import TelegramClient, functions, events, types
from pytgcalls import PyTgCalls
from pytgcalls.types import ChatUpdate, MediaStream, RecordStream
from pytgcalls.exceptions import CallBusy, NotInCallError

# ==========================================
# CRITICAL: TELEGRAM VOIP ENGINE (STABLE)
# ==========================================
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(message)s')
logger = logging.getLogger(__name__)

API_ID = "28169065"
API_HASH = "df21347fb624907196d9981c6373bba3"
SESSION_NAME = 'personal_account'

# PATH SETUP
ffmpeg_bin = r"C:\Users\SOPANHA\AppData\Local\Python\pythoncore-3.14-64\Lib\site-packages\static_ffmpeg\bin\win32"
os.environ["PATH"] += os.pathsep + ffmpeg_bin
ffmpeg_exe = os.path.join(ffmpeg_bin, "ffmpeg.exe")

# GLOBALS
client = None
pytgcalls_app = None
update_callback = None
audio_in_proc = None # Browser -> Telegram
audio_out_proc = None # Telegram -> Browser
_broadcaster_task = None
_port_counter = 7000 # Higher ports to avoid conflicts
pending_call = None

async def init_bot():
    global client, pytgcalls_app
    client = TelegramClient(SESSION_NAME, int(API_ID), API_HASH)
    
    @client.on(events.NewMessage)
    async def handler(event):
        logger.info(f"New Telegram Message: {event.chat_id} - {event.message.message[:20]}...")
        if update_callback:
            # Detect voice note
            voice_url = None
            if event.message.voice:
                try:
                    path = await event.message.download_media(file=f"frontend/voice_{event.message.id}.ogg")
                    voice_url = f"/static/voice_{event.message.id}.ogg"
                except: pass

            data = {
                "type": "new_message",
                "chat_id": str(event.chat_id),
                "sender_id": str(event.sender_id or event.chat_id),
                "text": event.message.message or ("[Voice Message]" if voice_url else "[Media]"),
                "time": event.message.date.strftime("%H:%M") if event.message.date else "",
                "is_out": event.out,
                "voice_url": voice_url
            }
            await update_callback(json.dumps(data))

    await client.connect()
    if not await client.is_user_authorized(): return
    
    pytgcalls_app = PyTgCalls(client)
    @pytgcalls_app.on_update()
    async def on_update(client, update):
        if isinstance(update, ChatUpdate) and getattr(update, "call", None):
            status = update.call.status
            logger.info(f"VOIP STATUS: {status} for {update.chat_id}")
            if status == "incoming" and update_callback:
                await update_callback(json.dumps({"type": "call-offer", "caller": str(update.chat_id)}))
            elif status == "ended":
                await cleanup_voip()
                if update_callback:
                    await update_callback(json.dumps({"type": "call-end"}))

    # Handler for 1-on-1 Calls (Telethon)
    @client.on(events.Raw)
    async def raw_handler(update):
        global pending_call
        if isinstance(update, types.UpdatePhoneCall):
            call = update.phone_call
            if isinstance(call, (types.PhoneCallRequested, types.PhoneCallWaiting)):
                pending_call = call
                caller_id = getattr(call, 'admin_id', 'Unknown')
                logger.info(f"VOIP: Incoming 1-on-1 Call Detected from {caller_id}")
                if update_callback:
                    await update_callback(json.dumps({
                        "type": "call-offer", 
                        "caller": str(caller_id),
                        "chat_id": str(caller_id)
                    }))
            elif isinstance(call, types.PhoneCallDiscarded):
                pending_call = None
                await cleanup_voip()
                if update_callback:
                    await update_callback(json.dumps({"type": "call-end"}))

    await pytgcalls_app.start()
    logger.info("VOIP ENGINE READY")

async def cleanup_voip():
    global audio_in_proc, audio_out_proc, _broadcaster_task
    logger.info("VOIP: Aggressive cleanup started...")
    if _broadcaster_task: 
        _broadcaster_task.cancel()
        logger.info("VOIP: Cancelled broadcaster task")
    _broadcaster_task = None
    
    # Aggressive kill
    for name, proc in [("IN", audio_in_proc), ("OUT", audio_out_proc)]:
        if proc:
            try:
                if proc.stdin: proc.stdin.close()
                proc.terminate()
                proc.kill()
                logger.info(f"VOIP: Killed {name} process")
            except: pass
    
    import subprocess
    try:
        subprocess.run(['taskkill', '/F', '/IM', 'ffmpeg.exe'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        logger.info("VOIP: System-wide ffmpeg kill executed")
    except: pass
    audio_in_proc = audio_out_proc = None

async def setup_audio_relays():
    global audio_in_proc, audio_out_proc, _broadcaster_task, _port_counter
    await cleanup_voip()
    
    _port_counter += 2
    if _port_counter > 9000: _port_counter = 7000
    p_out, p_in = _port_counter, _port_counter + 1
    
    # 1. OUTBOUND (MIC -> TELEGRAM)
    # Using Raw PCM over UDP - zero overhead
    audio_in_proc = await aio.create_subprocess_exec(
        ffmpeg_exe,
        '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0',
        '-c:a', 'libopus', '-b:a', '32k', '-f', 'mpegts', f'udp://127.0.0.1:{p_out}?pkt_size=1316',
        stdin=aio.subprocess.PIPE, stderr=aio.subprocess.DEVNULL
    )

    # 2. INBOUND (TELEGRAM -> BROWSER)
    # Critical: Use low_delay flags to prevent the 14s wait
    audio_out_proc = await aio.create_subprocess_exec(
        ffmpeg_exe,
        '-protocol_whitelist', 'file,udp,rtp',
        '-fflags', 'nobuffer+fastseek+flush_packets', '-flags', 'low_delay',
        '-probesize', '32', '-analyzeduration', '0',
        '-i', f'udp://127.0.0.1:{p_in}?listen=1',
        '-f', 's16le', '-ac', '2', '-ar', '48000', 'pipe:1',
        stdout=aio.subprocess.PIPE, stderr=aio.subprocess.DEVNULL
    )
    _broadcaster_task = aio.create_task(broadcast_remote_audio(audio_out_proc))
    
    return p_out, p_in

async def broadcast_remote_audio(proc):
    try:
        while True:
            chunk = await proc.stdout.read(3840) # 40ms of stereo 48k
            if not chunk: break
            if update_callback:
                await update_callback(json.dumps({
                    "type": "audio-out",
                    "data": base64.b64encode(chunk).decode('utf-8')
                }))
    except: pass

async def request_telegram_call(chat_id: str):
    try:
        p_out, p_in = await setup_audio_relays()
        peer = await client.get_input_entity(int(chat_id) if chat_id.lstrip('-').isdigit() else chat_id)
        target_id = peer.user_id if hasattr(peer, 'user_id') else chat_id
        
        logger.info(f"VOIP: Requesting call for {target_id} (Ports: p_out={p_out}, p_in={p_in})")
        
        # RecordStream = Telegram -> Backend (uses p_out because audio_out_proc reads from p_out)
        await pytgcalls_app.record(target_id, RecordStream(f"udp://127.0.0.1:{p_out}"))
        
        # Initial signaling silence to wake up the peer
        silence = os.path.join(os.getcwd(), "silence.wav")
        if not os.path.exists(silence):
            with wave.open(silence, 'wb') as wf:
                wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(48000)
                wf.writeframes(b'\x00' * 48000)
        
        # MediaStream = Backend -> Telegram (uses p_in because audio_in_proc writes to p_in)
        await pytgcalls_app.play(target_id, MediaStream(f"udp://127.0.0.1:{p_in}"))
        return True, "Calling..."
    except Exception as e: return False, str(e)

async def answer_telegram_call(chat_id: str):
    global pending_call
    try:
        p_out, p_in = await setup_audio_relays()
        
        # Determine the target peer
        if pending_call and hasattr(pending_call, 'admin_id'):
            target_id = pending_call.admin_id
        else:
            peer = await client.get_input_entity(int(chat_id) if str(chat_id).lstrip('-').isdigit() else chat_id)
            target_id = getattr(peer, 'user_id', getattr(peer, 'chat_id', chat_id))
        
        logger.info(f"VOIP: Answering call for {target_id}")
        # Telegram -> Backend
        await pytgcalls_app.record(target_id, RecordStream(f"udp://127.0.0.1:{p_out}"))
        await aio.sleep(0.1)
        # Backend -> Telegram
        await pytgcalls_app.play(target_id, MediaStream(f"udp://127.0.0.1:{p_in}"))
        
        pending_call = None
        return True, "Call Answered"
    except Exception as e: 
        logger.error(f"VOIP: Answer error: {e}")
        return False, str(e)

async def hangup_telegram_call(chat_id: str = None):
    logger.info(f"VOIP: Hangup request for {chat_id}")
    try:
        if chat_id:
            try:
                # Direct ID resolution
                clean_id = str(chat_id).strip()
                target_id = int(clean_id) if clean_id.lstrip('-').isdigit() else clean_id
                await pytgcalls_app.leave_call(target_id)
                logger.info(f"VOIP: Successfully left call for {target_id}")
            except Exception as e:
                logger.warning(f"VOIP: leave_call attempt finished for {chat_id}: {e}")
        
        await cleanup_voip()
        return True, "Call Hung Up"
    except Exception as e: 
        logger.error(f"VOIP: Global hangup error: {e}")
        await cleanup_voip()
        return False, str(e)

async def handle_audio_chunk(data_base64: str):
    if audio_in_proc and audio_in_proc.stdin:
        try:
            chunk = base64.b64decode(data_base64)
            audio_in_proc.stdin.write(chunk)
        except: pass

# ==========================================
# DATA API
# ==========================================
async def get_dialogs():
    if not client or not client.is_connected(): return []
    try:
        dialogs = []
        async for d in client.iter_dialogs(limit=50):
            dialogs.append({
                "id": str(d.id), 
                "name": d.name or "Unknown", 
                "unread_count": d.unread_count, 
                "message": d.message.message[:30] if d.message and d.message.message else "", 
                "time": d.message.date.strftime("%H:%M") if d.message and d.message.date else ""
            })
        return dialogs
    except: return []

async def get_messages(chat_id: str):
    if not client or not client.is_connected(): return []
    try:
        if isinstance(chat_id, str) and chat_id.lstrip('-').isdigit(): chat_id = int(chat_id)
        messages = []
        async for m in client.iter_messages(chat_id, limit=50):
            voice_url = None
            if m.voice:
                fname = f"frontend/voice_{m.id}.ogg"
                if not os.path.exists(fname):
                    try: await m.download_media(file=fname)
                    except: pass
                voice_url = f"/static/voice_{m.id}.ogg"

            messages.append({
                "id": m.id, 
                "text": m.message or ("[Voice Message]" if voice_url else "[Media]"), 
                "sender": "mine" if m.out else "theirs", 
                "time": m.date.strftime("%H:%M") if m.date else "",
                "voice_url": voice_url
            })
        return list(reversed(messages))
    except: return []

async def search_users(q: str):
    if not client or not client.is_connected(): return []
    try:
        result = await client(functions.contacts.SearchRequest(q=q, limit=10))
        return [{"id": str(u.id), "name": f"{u.first_name or ''} {u.last_name or ''}".strip(), "username": u.username} for u in result.users]
    except: return []

async def search_history(chat_id: str, q: str):
    if not client or not client.is_connected(): return []
    try:
        if isinstance(chat_id, str) and chat_id.lstrip('-').isdigit(): chat_id = int(chat_id)
        messages = []
        async for m in client.iter_messages(chat_id, search=q, limit=20):
            messages.append({"id": m.id, "text": m.message, "sender": "mine" if m.out else "theirs", "time": m.date.strftime("%H:%M")})
        return messages
    except: return []

async def send_message_to_chat(chat_id: str, text: str):
    try:
        if isinstance(chat_id, str) and chat_id.lstrip('-').isdigit(): chat_id = int(chat_id)
        await client.send_message(chat_id, text)
    except: pass

async def send_voice_message(chat_id: str, file_path: str):
    try:
        if isinstance(chat_id, str) and chat_id.lstrip('-').isdigit(): chat_id = int(chat_id)
        await client.send_file(chat_id, file_path, voice_note=True)
    except: pass

async def send_sticker(chat_id: str, sticker_id: str):
    try:
        if isinstance(chat_id, str) and chat_id.lstrip('-').isdigit(): chat_id = int(chat_id)
        await client.send_file(chat_id, sticker_id)
    except: pass

def set_update_callback(cb):
    global update_callback
    update_callback = cb
