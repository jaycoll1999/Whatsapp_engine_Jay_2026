# WhatsApp Engine

## Description
Standalone WhatsApp Engine service for handling WhatsApp connections and QR generation.

## Installation
```bash
npm install
```

## Usage
```bash
# Start WhatsApp Engine
npm start

# Or for development
npm run dev
```

## API Endpoints
- `GET /health` - Health check
- `GET /session/{deviceId}/qr` - Get QR code
- `POST /session/{deviceId}/logout` - Logout device

## Default Port
- **Port**: 3002

## Dependencies
- @whiskeysockets/baileys
- express
- cors
- qrcode
- dotenv

## Features
- QR code generation
- Session management
- WhatsApp connection handling
- Health monitoring
