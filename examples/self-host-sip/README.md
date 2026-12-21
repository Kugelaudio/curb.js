# Phone calls over SIP on self-hosted LiveKit

A front-desk agent that answers your own phone numbers on a LiveKit server you run. Nothing here
needs a Curb account: the model is any OpenAI-compatible endpoint, speech is OpenAI's, and the
phone line is LiveKit's SIP service.

- [`src/agent/agent.tsx`](./src/agent/agent.tsx): the agent. It reads the caller's number from the
  phone line and books a callback on it.
- [`src/sip/settings.ts`](./src/sip/settings.ts): checks every LiveKit and SIP setting at once and
  names each one that is missing or malformed (`npm run sip:check`, exit code 78).
- [`src/sip/setup.ts`](./src/sip/setup.ts): creates the inbound trunk and the dispatch rule that
  sends each call to this worker (`npm run sip:setup`, safe to run again).
- [`livekit/compose.yaml`](./livekit/compose.yaml): LiveKit, its SIP service and Redis on one host.

Try the agent with no key and no phone:

```bash
npx curb check
LLM_BASE_URL=http://127.0.0.1:11434/v1 LLM_MODEL=llama3.3 npx curb test   # any OpenAI-compatible model
```

Put it on a phone line:

```bash
cp .env.example .env    # fill it in
docker compose --env-file .env -f livekit/compose.yaml up -d
npm run sip:check
npm run sip:setup
npm start
```

The guide walks through each step: [Phone calls over SIP](https://curbjs.com/docs/sip-trunking/).
