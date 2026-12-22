# LLMLYNX

https://github.com/user-attachments/assets/30022641-a642-4f39-8653-a8ba9cc40263

---

## Overview

LLMLYNX is a lightweight harness and interface for Large Language Models (LLMs). It's designed with a local-first mindset and intended to get the most out of models that can run on consumer hardware. Nevertheless, it supports models of any size, including external API calls through Open Router or OpenAI. Model interactions via [Ollama](https://ollama.ai/) and data storage happen locally so your data remains your own property.    

LLMLYNX is designed to be:

- **Self‑contained**: Can run entirely on your own machine or server, including inference, so you own the full chain from query to data storage.
- **Performant**: Context is automatically compressed and managed when approaching window limits so agents can operate over long horizons while maintaining task focus.
- **Secure**: web content is screened for prompt injection and malicious code, code execution happens inside of an isolated sandbox environment.

This project is in active development, so expect things to break along the way. 

<p align="center" style="padding:16px;">
  <img src="./public/screen.png" alt="LLMLYNX Logo" />
</p>

> ⚠️ **Warning:** LLMs hallucinate: they can sound convincing and still be wrong. 


---

## 🚀 Quick Start

You need Git, Node.js 20.9 or newer and Docker (Docker Desktop on Windows). For local models you need [Ollama](https://ollama.ai).

### Setup on Linux

```bash
git clone https://github.com/rudyvdbrink/llmlynx.git
cd llmlynx
node scripts/setup-env.mjs
docker compose run --rm web node_modules/.bin/prisma migrate deploy
docker compose up -d
```

Open http://localhost:3000 and sign up.

### Setup on Windows

```bash
git clone https://github.com/rudyvdbrink/llmlynx.git
cd llmlynx
npm install
npx prisma generate
npm run db:migrate
docker compose up -d searxng mcp-searxng browser egress files guard clamav code code-egress
npm run build
npm start
```

Open http://localhost:3000 and sign up.

---

## Usage

### Settings

Settings are in `.env`, which setup creates from `.env.example` with its secrets and package limits filled in. The file documents every setting; the most important ones are:

| Variable | Purpose |
|---|---|
| `ALLOWED_SIGNUP_EMAILS` | Comma-separated emails that may sign up. Empty allows everyone |
| `SYSTEM_PROMPT` | Default system prompt for Ollama models and agents |
| `OLLAMA_URL` | Default Ollama server, if it does not run on `http://localhost:11434`. Users can set their own |
| `OLLAMA_PARALLEL_SUBAGENTS` | Allow concurrent Ollama subagents. Defaults to `false` |
| `OPENAI_PARALLEL_SUBAGENTS` | Allow concurrent OpenAI subagents. Defaults to `true` |
| `OPENROUTER_PARALLEL_SUBAGENTS` | Allow concurrent OpenRouter subagents. Defaults to `true` |


### Model providers

Each user connects their own providers on the **Account** page:

- **Ollama**: the address of an Ollama server, e.g. `192.168.1.20`. Without one, the `OLLAMA_URL` default is used.
- **OpenAI** and **OpenRouter**: an API key. The provider's models become available once a key is saved.

### Agents and tools

On the **Agents** page you combine a base model from any connected provider with a system prompt, tools and generation options. You can decide to enable individual tools for individual agents, including code execution and versioning with git.

<p align="center" style="padding:16px;">
  <img src="./public/screen_agents.png" alt="LLMLYNX Logo" />
</p>

Custom agents can search the web, read pages, browse them in a real browser, take screenshots, read, create and edit files, download files, run code and use git if their tools are selected. Tools are off by default: on the **Agents** page, each tool has a checkbox. A tool is only offered when the agent's base model supports it (Ollama and the OpenRouter model list say whether a model can call tools and see images).

| Tool | Function | Requires |
|---|---|---|
| Web search | Searches the web through a private SearXNG instance | a model that can call tools |
| Read pages | Reads a page, PDF or text file as text, without running JavaScript | a model that can call tools |
| Browse pages | Opens pages in a real Chromium of the chat's own and works in them: clicks, types, scrolls, reads and goes back, with the page's elements as refs. For pages that need JavaScript or a login, or that refuse simple readers; the chat's cookies and logins stay for an hour after its last call | a model that can call tools |
| Screenshots | Looks at a screenshot of the page open in the browser | a model that can call tools and see images, and Browse pages |
| Read files | Reads attached files and files it created, also the parts of long files that did not fit in the message | a model that can call tools |
| Look at PDF pages | Looks at PDF pages as images, for scanned pages, charts and layout | a model that can call tools and see images |
| Create text files | Text, markdown, CSV, JSON and code files | a model that can call tools |
| Edit files | Find-and-replace edits in text and code files, and in the text of Word, PowerPoint and Excel files, whose formatting stays; Excel cells can be set. Each edit gives a new version | a model that can call tools |
| Create documents | Word, PDF and PowerPoint files, written by the model in markdown | a model that can call tools |
| Create spreadsheets | Excel workbooks, with formulas | a model that can call tools |
| Download files | Downloads a file, such as a dataset, a report or a picture, into the chat's sandbox, for code to work on or to show in the chat. Through the chat's browser session when the site needs its cookies or a real browser | a model that can call tools |
| Run code | Runs Python, JavaScript, TypeScript and shell commands (such as pytest or npm test) in the chat's sandbox, without network. numpy, pandas, scipy, matplotlib, openpyxl, pillow and pytest are built in. Charts and pages it makes show in the chat when the agent shows or shares them | a model that can call tools |
| Install packages | Installs packages from PyPI and npm for the chat's code: ready-built wheels only, and npm packages without their install scripts | Run code |
| Git | Clones public repositories over HTTPS into the chat's sandbox, and runs git on them: history, diffs, branches, commits, merges and pulls. Nothing can be pushed | a model that can call tools |

An agent with any tool that works on files can also give you a file of its sandbox, as a card below its reply.

### Subagents

On the **Agents** page, open **Subagents** and select which agents this agent can call. Each saved agent uses its own model, instructions, tools, settings and secrets. **Custom** starts a fresh copy of the calling agent. By default, three subagents can work at the same time, including nested ones; more wait their turn. Subagents can be nested three deep. Each delegation also counts as a tool call for the caller.

Each subagent starts with just the assigned query and its configured instructions. Only the query and final answer enter the caller's chat history for the model. Expand a subagent in the chat to see its progress, tool calls and any reasoning the provider shares. API charges count toward the chat total.

For example, give a subagent **Read files** and ask it to summarize an uploaded report by name. The agents share the chat's files. If another agent changes a file during the task, a rejected edit tells the agent to read the current file before retrying. Each subagent gets its own temporary browser session.

### The sandbox

A chat instance can create a dedicated sandbox, which is an isolated environment where code can run and files stored. Files are scanned for viruses before going into the sandbox and before being shown to the user. Code runs in a jail, with only a copy of the chat's files and no network or system file access, so it cannot reach the internet, your LAN, the app or the other containers. The sandbox thus lets the an agent modify and run code safely, and produce artifacts at your request.

<p align="center" style="padding:16px;">
  <img src="./public/screen_sandbox_plot.png" alt="LLMLYNX Logo" />
</p>

All tools and guards run in their own containers:

| Container | Purpose |
|---|---|
| `searxng` | Metasearch engine. Not reachable from outside the stack |
| `mcp-searxng` | [mcp-searxng](https://github.com/ihor-sokoliuk/mcp-searxng): search and page reading, as an MCP server on `127.0.0.1:8790` |
| `browser` | `tools/browser-nd`: one real Chromium (Debian's, on amd64 and arm64 alike) per chat, headed on its own Xvfb display, driven through [nodriver](https://github.com/ultrafunkamsterdam/nodriver) with uBlock Origin Lite, as an MCP server on `127.0.0.1:8791`. Also downloads files for the Download files tool. Sessions live on a tmpfs and are destroyed when they end |
| `egress` | Proxy that all browser traffic goes through. It refuses private, loopback and LAN addresses |
| `files` | `tools/files`: reads, creates and edits files, as an MCP server on `127.0.0.1:8792`. Built on [MarkItDown](https://github.com/microsoft/markitdown) (documents to markdown), [pypdfium2](https://github.com/pypdfium2-team/pypdfium2) (PDF pages to images), [python-docx](https://github.com/python-openxml/python-docx), [python-pptx](https://github.com/scanny/python-pptx) and [openpyxl](https://openpyxl.readthedocs.io) (Office files), and [Pandoc](https://pandoc.org) with [Typst](https://typst.app) (documents from markdown). Files come and go in the calls: it keeps nothing and fetches nothing |
| `guard` | `tools/guard`: scans text for prompt injections with [Llama Prompt Guard 2](https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-22M) on the CPU, as an MCP server on `127.0.0.1:8793`. Not a tool of the models: the app calls it for web content and attached files. See [Security](#security) |
| `clamav` | [ClamAV](https://www.clamav.net): scans attached files and web content for malware, on `127.0.0.1:3310`. Only its signature updates come from the internet |
| `code` | `tools/code`: runs code in [bubblewrap](https://github.com/containers/bubblewrap) jails without network (Python and Node.js), installs packages per chat, and runs git, as an MCP server. It reaches nothing but `code-egress` and clamd |
| `code-egress` | The code container's only way in and out: it passes the app's calls on (`127.0.0.1:8794`), lets installs reach PyPI and npm, and git's downloads reach public addresses over HTTPS, and nothing else |

---

## Security

**Scanning.** Everything an agent gets from the internet is checked on the server before a model sees it. Nothing is sent to an outside service for this. ClamAV scans for viruses, and a custom [ONNX export of Llama Prompt Guard 2](https://github.com/rudyvdbrink/PromptGuardONNX) scans for prompt injection. Files you attach yourself are scanned for viruses only.

- A virus: the file is refused, or the web content is thrown away.
- A prompt injection: the reply pauses, and you choose to remove the content and continue, or to mark it fine: then the model gets it, and the flagged text is kept in your database as a false positive, to fine-tune the scanner on. A chevron shows the text that was flagged.
- Content that could not be checked is withheld.

**Secrets.** Passwords and recovery codes are stored as salted bcrypt hashes. API keys for OpenAI and OpenRouter must stay readable to be used, so they are encrypted (AES-256-GCM). Setup creates the encryption key, and a random token for each container. The containers can only be reached from the machine itself and are gated by an access token. 



---

## Development

See [How a chat message travels through LLMLYNX](src/server/chat/README.md) for the code layout, message lifecycle and test commands.

## 📄 License

The author retains full copyright. You are free to use and enjoy it, but you need permission to modify or adapt code. 
