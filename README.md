# Familiar

<p align="center">
    <b>Your personal AI assistant workhorse. Secure. Self-hosted. Markdown.</b>
</p>
<p align="center">
    <a href="https://getfamiliar.sh/docs"><img src="https://img.shields.io/badge/docs-getfamiliar.sh/docs-FFD700?style=for-the-badge" alt="Documentation"></a>
    <a href="https://github.com/getfamiliar/familiar/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" alt="License: MIT"></a>
</p>
<p align="center">
    Familiar is an agent harness built to be your personal assistant - running 24/7 in the background, reliably doing your tedious tasks. It is highly secure by default, set up in under an hour, and brings the things a good PA needs out of the box.
</p>

## What are the highlights that make it especially suitable as a personal assistant?

* **Focus on security.** A personal assistant needs access to your most sensitive data to be truly helpful. Familiar protects your data thoroughly: your assistant runs in an isolated sandbox without internet access and never sees secrets like your logins or API keys. Same goes for tools like MCPs. All files are stored locally on your device.
* **Mails, Calendar, Cloud Storage, Web - the access a personal assistant needs, out of the box.** Familiar can triage your mails, summarize your WhatsApp groups and store invoices from mails in your Sharepoint or OneDrive folders. 
* **The memory of an elephant (or a really good PA).** Familiar remembers people, meetings, facts, orders, places. Not sure about the last time you had lunch with James or what book you recommended to him? Your assistant helps you out - and asks about open questions. And if you want to, you can examine and edit the whole memory - it's markdown files in your workspace.
* **Designed to reliably do tedious tasks.** Create Standard Operating Procedures in plain and simple markdown files. Familiar will follow the SOPs for a certain event like "new mail arrived" - traceable, correctable, repeatable. At its heart, it's an event processing engine, not just a bunch of chats.
* **Opinionated setup to get you going with best practices.** Sure, you can get all the AI assistants to do anything. But it requires building and fiddling. Familiar comes with a set of best practices - get a SSL-secured web interface up and running in your tailnet ASAP, for example.

Additionally, Familiar gives you what you'd expect from any good AI agent:

* **Messengers, Phone, Web - interact with your assistant where you already are.** Get a briefing for the next meeting on Telegram, talk to your assistant via phone while in the car, send it voice messages in WhatsApp to delegate tasks.
* **Extend with plugins and MCPs.** Your assistant can do most of the things a human with a laptop can do. The whole world of MCPs can be used with Familiar - collect data from your Whoop, upload invoices to Qonto, read the notes on your Remarkable. For special cases (or where MCPs don't work well), there are Familiar plugins.
* **Skills and recipes.**


## Value privacy and independence? We've got you.

With Familiar, all your data is stored on your device. Familiar can use any combination of cloud LLMs you like, but they are used only for inference, not for storage.

* **Model and vendor independent.** Familiar works with most cloud LLMs. Let DeepSeek Flash do your mail triage, Opus write your briefings and Sol create your documents. Or the other way round - each event type can be assigned a different model, switching is just one line changed. It's easy to use the best tool for the job and save money doing it.
* **All your processes and memories in markdown.** One folder structure with markdown files contains everything. No lock-in, no personal data persistently stored with some shady cloud provider.
* **Total transparency and control.** Every word that is sent to the LLM comes from the markdown files. You can change it all, modify and tweak it. No hidden system prompts, no changing baselines.

## Easy setup: just talk to your assistant.

...

# How Familiar works

## Familiar is not (only) a chat, it's an event processing engine

With Familiar, everything that happens in the world is an event. Even when you chat with it, each chat message is an event, just like a new incoming mail. There are two ways Familiar starts acting:

* An event happens. "New e-mail in your inbox", for example. Most events are emitted by Familiar plugins. Plugins can monitor your mailbox or your WhatsApp account. Each event is processed by a _handler file_.
* A scheduled cronjob happens. You can schedule handlers to be executed on certain points in time. Perfect for your daily morning briefing or the monthly bookkeeping run.

This structured approach makes repeatable success and improvement by reflection easy - instead of a puddle of chats and unknown, moving prompts, you have clear files and know exactly what your agent did and why. Simply ask "Why did you archive the mail from John 5mins ago?" and the agent will read the full execution report of that event and explain what it decided without guessing or hallucinating.

## Handler files: Markdown files become your standard operating procedures

Events have topics - "chat:whatsapp:group" is the topic for new WhatsApp group messages, "mail:new:ms365" is the topic for new mails in your MS365 account. Each event starts a new, separate run for the agent. 

**Fixed handler file path per event topic.** For each event, there's a markdown file in your workspace that tells the agent what to do. We call it a "handler file". The topic defines where the file is - for the WhatsApp group message example, the file is `chat/whatsapp/group.md`. This file is included in the system prompt the agent receives.

**index.md in a folder is okay, too.** Instead of `chat/whatsapp/group.md`, you can also use `chat/whatsapp/group/index.md`. This is useful if you have other handlers dealing with WhatsApp group messages (like a daily digest) and want to keep them together in a folder. And for root topics like "chat", it has to be the `chat/index.md` file as no handlers are allowed in the root of the workspace.

**The most specific handler wins.** For the event topic "mail:new:ms365", Familiar first checks if `mail/new/ms365.md` exists. If not, it checks `mail/new.md` and then `mail/index.md`. This way, you could use the same handler `mail/new.md` for all incoming mails, regardless of where they come from.

## Cronjobs: Schedule work

You can create handler files that do not match an event topic and add a `cron:` statement in the file to schedule its execution. Thats's perfect for your daily morning briefing. For example, this handler creates a morning briefing and sends it via chat:

```md
---
cron: at 07:00
outputChat: true
---

Your job is to prepare a daily briefing for the user. The briefing should contain the following aspects:

* Todays calendar events
* Weather forecast for the day - home address usually, but consider todays event locations as well
* The Jira tickets for today
* The Whoop metrics for today (sleep, recovery, strain) and any relevant insights

If you determine that the user has to travel with the Tesla today, check the battery level with the tool `tesla_info` and include it in the briefing. If the battery is below 20%, include a warning and suggest charging it.

Combine all that to a motivating and inspiring briefing for the user to start their day.

...
```

## Tools: Plugins and MCPs to do (almost) anything

To give your assistant tools to interact with the world, Familiar supports MCPs. They can run **locally (with npm or pypi, securely sandboxed in their own docker containers) or remotely**.

Traditionally, MCPs can be a little tricky to get going. But don't worry, Familiar does the research & setup for you: just tell it what you want to do and it:

* Searches for matching MCPs in the Docker MCP Registry and the Official MCP Registry
* Reads the documentation, judges the trust signals
* Manages the whole setup for you, asking back if settings or more information is required

Familiar also helps you decide which tools the agent should be allowed to use. For example, all runs can read, but only direct chats with you are allowed to create or delete. 

For many tasks, existing MCPs aren't a good match. Processing e-mail inboxes, for example: classic MCP integrations often are cumbersome and real token furnaces as they have to parse through things again and again. For cases like these, **specialized Familiar plugins** do the job - processing the inbox in "normal code" and passing pre-processed, deduplicated and clean e-mails to the agent.

# Architecture

## Containers for everything

...

## Security Model

...

