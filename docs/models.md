# Models: the LLM, speech to text and text to speech

Argos uses three optional AI services:

| Service | Used for | Settings |
| --- | --- | --- |
| LLM (chat) | voice replies, briefs, other small text jobs | `HUB_LLM_URL`, `HUB_LLM_MODEL`, `HUB_LLM_KEY` or `HUB_LLM_KEY_FILE` |
| Speech to text | voice and dictation | `HUB_STT_URL`, `HUB_STT_MODEL`, `HUB_STT_KEY` or `HUB_STT_KEY_FILE` |
| Text to speech | voice replies, briefs read aloud | `HUB_TTS_URL`, `HUB_TTS_MODEL`, `HUB_TTS_VOICE`, `HUB_TTS_KEY` or `HUB_TTS_KEY_FILE` |
| Narrator (optional) | a second voice; text to speech covers when it fails | `HUB_NARRATOR_URL`, `HUB_NARRATOR_KEY` or `HUB_NARRATOR_KEY_FILE` |

A service whose URL is blank is **off**. Voice (the mic and hands-free buttons) needs all three of
speech to text, the LLM and text to speech; the app hides it otherwise. Briefs work with just the
LLM (and are read aloud when text to speech is set).

Every service speaks the OpenAI API, so each one can be a server on your own box or a hosted
provider, and you can mix them (for example a local LLM with hosted speech).

- **URLs** are base URLs: `http://127.0.0.1:11501`, `http://127.0.0.1:11501/v1` and the full
  endpoint all work. The hub calls `/v1/chat/completions`, `/v1/audio/transcriptions` and
  `/v1/audio/speech`, and checks health with `/health` (or `/v1/models` where there is none).
- **Keys**: `HUB_*_KEY` is the key itself; `HUB_*_KEY_FILE` is a file whose first non-comment line is
  the key (keep it `chmod 600`; use an absolute path, since systemd doesn't expand `~`). Each key
  is sent only to its own service's URL and is never logged. No key set: no `Authorization` header.
- Check everything with `bun run doctor` (it says whether each service answers, never the keys).

## Local (the default for an always-on home box)

The suggested setup, commented out in `.env.example`: everything on the box itself, on loopback,
nothing leaves the house. It wants a GPU (or a patient CPU) for the LLM; speech is fine on a CPU.

| Service | Suggested server | Port |
| --- | --- | --- |
| LLM | Gemma (an instruction-tuned GGUF, e.g. Gemma 4 12B) on [llama.cpp](https://github.com/ggml-org/llama.cpp)'s `llama-server` | 11501 |
| Speech to text | Whisper (large-v3-turbo) on [whisper.cpp](https://github.com/ggml-org/whisper.cpp)'s `whisper-server`, or [Speaches](https://github.com/speaches-ai/speaches) | 11503 |
| Text to speech | [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) | 11505 |

Start each one bound to 127.0.0.1 (check each project's README for current flags), for example:

```bash
# LLM: --jinja enables tool calls, which the voice agent uses
llama-server -m ~/models/gemma-it.gguf --host 127.0.0.1 --port 11501 --jinja \
  --api-key-file ~/.config/argos/llm-key          # optional

# Speech to text, answering on the OpenAI path
whisper-server -m ~/models/ggml-large-v3-turbo.bin --host 127.0.0.1 --port 11503 \
  --inference-path /v1/audio/transcriptions

# Text to speech
docker run -d --restart unless-stopped -p 127.0.0.1:11505:8880 ghcr.io/remsky/kokoro-fastapi-cpu
```

Then in `~/.config/argos/hub.env`:

```bash
HUB_LLM_URL=http://127.0.0.1:11501
HUB_LLM_MODEL=gemma-4-12b-it          # llama-server ignores it; Ollama and others need the real name
HUB_LLM_KEY_FILE=/home/you/.config/argos/llm-key   # only if you started the server with a key
HUB_STT_URL=http://127.0.0.1:11503
HUB_TTS_URL=http://127.0.0.1:11505
HUB_TTS_VOICE=bm_george               # any Kokoro voice; this is the default
```

and `systemctl --user restart argos`. With a server on the box, on your LAN or on your tailnet,
the hub also sends llama.cpp's extras (thinking off, prompt caching) and warms the model up while
you're still talking, so the first words come back sooner.

Other local servers work too: Ollama (`HUB_LLM_URL=http://127.0.0.1:11434/v1`, set
`HUB_LLM_MODEL`), vLLM, LM Studio.

## Hosted (no GPU needed)

Any OpenAI-compatible provider. Put each key in its own file (`chmod 600`) and point at it.

OpenAI for everything:

```bash
HUB_LLM_URL=https://api.openai.com/v1
HUB_LLM_MODEL=gpt-4o-mini
HUB_LLM_KEY_FILE=/home/you/.config/argos/openai-key
HUB_STT_URL=https://api.openai.com/v1
HUB_STT_MODEL=whisper-1
HUB_STT_KEY_FILE=/home/you/.config/argos/openai-key
HUB_TTS_URL=https://api.openai.com/v1
HUB_TTS_MODEL=tts-1
HUB_TTS_VOICE=alloy
HUB_TTS_KEY_FILE=/home/you/.config/argos/openai-key
```

Mixing providers, for example OpenRouter for the LLM and Groq for fast speech to text:

```bash
HUB_LLM_URL=https://openrouter.ai/api/v1
HUB_LLM_MODEL=google/gemma-3-27b-it
HUB_LLM_KEY_FILE=/home/you/.config/argos/openrouter-key
HUB_STT_URL=https://api.groq.com/openai/v1
HUB_STT_MODEL=whisper-large-v3-turbo
HUB_STT_KEY_FILE=/home/you/.config/argos/groq-key
HUB_TTS_URL=http://127.0.0.1:11505    # Kokoro on the box
```

What a hosted service needs to support:

- LLM: streaming chat completions with `max_tokens`, tool calls (the voice agent's tools) and
  `response_format` JSON schema (briefs and other structured jobs). Most chat models do; some
  reasoning-only models refuse `max_tokens`.
- Speech to text: `/v1/audio/transcriptions` taking a WAV file and returning JSON `{ text }`.
- Text to speech: `/v1/audio/speech` returning `response_format: "wav"`.

Hosted services see what you say to the voice agent and the text it reads aloud, and they bill
per use. Briefs and voice call the LLM a few times a day and per spoken turn.
