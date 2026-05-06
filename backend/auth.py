import asyncio
from telethon import TelegramClient

print("=== Manual Telegram Login ===")
print("You will need an API_ID and API_HASH from https://my.telegram.org/")
API_ID = input("Enter your API ID: ")
API_HASH = input("Enter your API HASH: ")

async def main():
    client = TelegramClient('personal_account', int(API_ID), API_HASH)
    # .start() will prompt for the phone number and verification code in the terminal
    await client.start()
    print("\nSuccessfully logged in! The session file 'personal_account.session' has been created.")
    print("You can now restart your FastAPI server with TELEGRAM_API_ID and TELEGRAM_API_HASH environment variables set.")
    await client.disconnect()

if __name__ == '__main__':
    asyncio.run(main())
