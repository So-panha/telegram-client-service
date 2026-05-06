import asyncio
from telethon import TelegramClient
from ntgcalls import NTgCalls

async def main():
    try:
        import ntgcalls
        print(f"ntgcalls version: {ntgcalls.__version__ if hasattr(ntgcalls, '__version__') else 'unknown'}")
        client = TelegramClient('temp_session', 12345, 'hash')
        ntg = NTgCalls(client)
        print("NTgCalls initialized successfully")
    except Exception as e:
        print(f"Error: {e}")

if __name__ == "__main__":
    asyncio.run(main())
