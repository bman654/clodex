# Changelog

## [2.26.0](https://github.com/bman654/clodex/compare/v2.25.3...v2.26.0) (2026-12-30)


### Features

* **webfetch:** choose who reads a page without switching chat models ([#390](https://github.com/bman654/clodex/issues/390)) ([4bc6331](https://github.com/bman654/clodex/commit/4bc633151332604e3b30b7a4a12b8e0778f3d3b9))

## [2.25.3](https://github.com/bman654/clodex/compare/v2.25.2...v2.25.3) (2026-12-21)


### Bug Fixes

* **search:** say WebSearch is unavailable on non-Claude models instead of faking results ([#388](https://github.com/bman654/clodex/issues/388)) ([6ff0a5b](https://github.com/bman654/clodex/commit/6ff0a5be3342ec89ab8014fc020962b25529273c)), closes [#387](https://github.com/bman654/clodex/issues/387)

## [2.25.2](https://github.com/bman654/clodex/compare/v2.25.1...v2.25.2) (2026-12-18)


### Bug Fixes

* **context:** keep long ChatGPT conversations from failing to compact and ending the turn ([#384](https://github.com/bman654/clodex/issues/384)) ([a8f77b0](https://github.com/bman654/clodex/commit/a8f77b0dca75054acb0c908f0dafac4cb5a99cab))

## [2.25.1](https://github.com/bman654/clodex/compare/v2.25.0...v2.25.1) (2026-12-15)


### Bug Fixes

* **proxy:** keep clodex running on older Node when an upload fails after the server replied ([#383](https://github.com/bman654/clodex/issues/383)) ([9692c71](https://github.com/bman654/clodex/commit/9692c7106c37f0c3aa13323c398bbc171efb4a56))
* **proxy:** recover replies cut off by laptop sleep or network loss instead of a ZlibError ([#381](https://github.com/bman654/clodex/issues/381)) ([d87642e](https://github.com/bman654/clodex/commit/d87642e8cce5ceda3845a0f6b890f873ae15fab9))

## [2.25.0](https://github.com/bman654/clodex/compare/v2.24.1...v2.25.0) (2026-12-14)


### Features

* **models:** list your aliases in Claude Code's /model picker again, without clodex patch ([#377](https://github.com/bman654/clodex/issues/377)) ([6dd2f82](https://github.com/bman654/clodex/commit/6dd2f82b78e2ddcdffa53eb6fed0251e17ed3de2))

## [2.24.1](https://github.com/bman654/clodex/compare/v2.24.0...v2.24.1) (2026-12-12)


### Bug Fixes

* **models:** make GPT-6.3 Astra available on ChatGPT plans ([#378](https://github.com/bman654/clodex/issues/378)) ([5d7148a](https://github.com/bman654/clodex/commit/5d7148a2705d66be96855987606b963de54198fe))

## [2.24.0](https://github.com/bman654/clodex/compare/v2.23.0...v2.24.0) (2026-12-11)


### Features

* **launch:** say when company policy blocks clodex models, and ship a copy admins can install ([#373](https://github.com/bman654/clodex/issues/373)) ([f3792f2](https://github.com/bman654/clodex/commit/f3792f28039f1f7ce5b4d06c2ab3b3f9cc3e19db))

## [2.23.0](https://github.com/bman654/clodex/compare/v2.22.1...v2.23.0) (2026-12-10)


### Features

* **context:** make agents on ChatGPT and other OpenAI models compact near their own window ([#370](https://github.com/bman654/clodex/issues/370)) ([dd6424c](https://github.com/bman654/clodex/commit/dd6424cdf2cad9bfc62161d3518d75414842902d))
* **context:** optionally make Claude Code compact at a non-Anthropic model's own window ([#362](https://github.com/bman654/clodex/issues/362)) ([0540636](https://github.com/bman654/clodex/commit/0540636658583d044d05bbb35cf015cb2a6c4a8e))
* **launch:** keep commands Claude Code runs off clodex's proxy on unpatchable versions ([#364](https://github.com/bman654/clodex/issues/364)) ([888b0de](https://github.com/bman654/clodex/commit/888b0de381c51c6ba838b9e2689311fada14a515))
* **models:** let subagents use clodex models on new Claude Code versions without patching ([#363](https://github.com/bman654/clodex/issues/363)) ([c3e11af](https://github.com/bman654/clodex/commit/c3e11af09a4aed3782389b43b4ee8e1c82ed12d6))


### Bug Fixes

* **compaction:** stop compaction failing on ChatGPT and other translated models in proxy mode ([#359](https://github.com/bman654/clodex/issues/359)) ([1e70f5d](https://github.com/bman654/clodex/commit/1e70f5d2461cb1803de814184f5b7f2aed51de7f))
* **launch:** keep Windows launch arguments intact by starting claude.exe without cmd.exe ([#358](https://github.com/bman654/clodex/issues/358)) ([f02448e](https://github.com/bman654/clodex/commit/f02448e0a02bf262e642ebc187400b72ce0c9ea9))
* **models:** let Windows sessions use clodex models instead of refusing every tagged agent ([#368](https://github.com/bman654/clodex/issues/368)) ([981c209](https://github.com/bman654/clodex/commit/981c209780a3a1959e403774e732e2bb895b4f03))
* **models:** refuse removed aliases instead of silently answering them with another model ([#361](https://github.com/bman654/clodex/issues/361)) ([dce1198](https://github.com/bman654/clodex/commit/dce1198be29c0757073e5053cf15265df14a9b8e))
* **models:** tell tmux-pane teammates to use in-process mode, not to end background sessions ([#369](https://github.com/bman654/clodex/issues/369)) ([a654f63](https://github.com/bman654/clodex/commit/a654f6355265244ddfe769bef97f044194af88f3))
* **patch:** explain that new Claude Code versions need no patch instead of failing ([#365](https://github.com/bman654/clodex/issues/365)) ([ee25703](https://github.com/bman654/clodex/commit/ee2570379da68452dcfa845b0f59657c0aec8e9c))

## [2.22.1](https://github.com/bman654/clodex/compare/v2.22.0...v2.22.1) (2026-12-03)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.335 instead of failing on all platforms ([#353](https://github.com/bman654/clodex/issues/353)) ([8fc26b1](https://github.com/bman654/clodex/commit/8fc26b142453f2b16271180a171afe43bea1213c))

## [2.22.0](https://github.com/bman654/clodex/compare/v2.21.9...v2.22.0) (2026-12-01)


### Features

* **auth:** sign in with ChatGPT through OpenAI's official app sign-in ([#351](https://github.com/bman654/clodex/issues/351)) ([b4f1b0f](https://github.com/bman654/clodex/commit/b4f1b0f512bf05a2a51f355ca13dd037dbd09d3a))

## [2.21.9](https://github.com/bman654/clodex/compare/v2.21.8...v2.21.9) (2026-11-17)


### Bug Fixes

* **models:** make GPT-6.2 models available on ChatGPT plans ([#348](https://github.com/bman654/clodex/issues/348)) ([df75807](https://github.com/bman654/clodex/commit/df7580742af6fb95c424af23bdbe8f20c316fabd))

## [2.21.8](https://github.com/bman654/clodex/compare/v2.21.7...v2.21.8) (2026-11-14)


### Bug Fixes

* **patch:** keep local patches working on Claude Code 2.1.314 and later instead of dropping them ([#347](https://github.com/bman654/clodex/issues/347)) ([855a7f4](https://github.com/bman654/clodex/commit/855a7f40c7248fff85b2bfb40da228e300b9d469))
* **patch:** make clodex patch work on Claude Code 2.1.325 instead of failing on every platform ([#345](https://github.com/bman654/clodex/issues/345)) ([34e89d0](https://github.com/bman654/clodex/commit/34e89d042ab9a80e5707e6a0f0e0fb7134ff554a))

## [2.21.7](https://github.com/bman654/clodex/compare/v2.21.6...v2.21.7) (2026-11-13)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.323 instead of failing on every platform ([#343](https://github.com/bman654/clodex/issues/343)) ([253b87a](https://github.com/bman654/clodex/commit/253b87a5f21315aa76a23627690c6071b7fe92eb))

## [2.21.6](https://github.com/bman654/clodex/compare/v2.21.5...v2.21.6) (2026-11-09)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.321 instead of failing on every platform ([#341](https://github.com/bman654/clodex/issues/341)) ([e3617e8](https://github.com/bman654/clodex/commit/e3617e8a5b2b3f59f799d5bfb9ee6d4727515eeb))

## [2.21.5](https://github.com/bman654/clodex/compare/v2.21.4...v2.21.5) (2026-10-30)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.314 instead of failing on every platform ([#339](https://github.com/bman654/clodex/issues/339)) ([803b26e](https://github.com/bman654/clodex/commit/803b26e62b90146176c8825fee5db3bd2fa40d27))

## [2.21.4](https://github.com/bman654/clodex/compare/v2.21.3...v2.21.4) (2026-10-24)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.310 instead of failing on every platform ([#336](https://github.com/bman654/clodex/issues/336)) ([3ae7bcc](https://github.com/bman654/clodex/commit/3ae7bcc03ac6ae9b12b2a3807ff22b6e05b6aaa4))

## [2.21.3](https://github.com/bman654/clodex/compare/v2.21.2...v2.21.3) (2026-10-22)


### Bug Fixes

* **patch:** let clodex patch Claude Code 2.1.308 on Linux x64 instead of refusing it ([#334](https://github.com/bman654/clodex/issues/334)) ([35126da](https://github.com/bman654/clodex/commit/35126dac45e88879e0f36adf9ca2f430fedbb348))

## [2.21.2](https://github.com/bman654/clodex/compare/v2.21.1...v2.21.2) (2026-10-20)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.304 instead of refusing every platform ([#332](https://github.com/bman654/clodex/issues/332)) ([102df08](https://github.com/bman654/clodex/commit/102df08287c4bc4e743805d8e6c6554a6b8bf875))

## [2.21.1](https://github.com/bman654/clodex/compare/v2.21.0...v2.21.1) (2026-10-14)


### Bug Fixes

* **models:** stop false long-context fee warnings for GPT-6.1 Sol on ChatGPT plans ([#329](https://github.com/bman654/clodex/issues/329)) ([58b656a](https://github.com/bman654/clodex/commit/58b656ab4906db3ef6caecc632507aa6b8c8b330))

## [2.21.0](https://github.com/bman654/clodex/compare/v2.20.0...v2.21.0) (2026-10-13)


### Features

* **models:** add Daybreak aliases for cybersecurity work on eligible ChatGPT models ([#327](https://github.com/bman654/clodex/issues/327)) ([c1f02eb](https://github.com/bman654/clodex/commit/c1f02eb21789289bea5d9e1f138bcb1b38d29201))


### Bug Fixes

* **oauth:** reuse ChatGPT's prompt cache for subagents and resumed chats ([#326](https://github.com/bman654/clodex/issues/326)) ([ad2f793](https://github.com/bman654/clodex/commit/ad2f7935b4534eb4252d72552e943f75e2e00cce))

## [2.20.0](https://github.com/bman654/clodex/compare/v2.19.0...v2.20.0) (2026-10-13)


### Features

* **providers:** add Ollama Cloud so its Kimi, GLM and DeepSeek models can run in Claude Code ([#320](https://github.com/bman654/clodex/issues/320)) ([c93a42d](https://github.com/bman654/clodex/commit/c93a42dacde0dd393f2df2b30df21140e849e3a1))

## [2.19.0](https://github.com/bman654/clodex/compare/v2.18.10...v2.19.0) (2026-10-10)


### Features

* **proxy:** keep Claude Code turns alive through network outages instead of failing ([#316](https://github.com/bman654/clodex/issues/316)) ([7f091fb](https://github.com/bman654/clodex/commit/7f091fb1ad74784eb08f85da0c46b1c3af3b8733))


### Bug Fixes

* **cli:** stop clodex occasionally hanging after a command finishes on Node 24 ([#319](https://github.com/bman654/clodex/issues/319)) ([34c4791](https://github.com/bman654/clodex/commit/34c47910e29e5c5d7994305186ae413ba7a5d609))

## [2.18.10](https://github.com/bman654/clodex/compare/v2.18.9...v2.18.10) (2026-10-06)


### Bug Fixes

* **patch:** make clodex patch work on Claude Code 2.1.290 instead of refusing every platform ([#314](https://github.com/bman654/clodex/issues/314)) ([eda1854](https://github.com/bman654/clodex/commit/eda185455738cae47f64999f62c41d8cd007eceb))

## [2.18.9](https://github.com/bman654/clodex/compare/v2.18.8...v2.18.9) (2026-10-05)


### Bug Fixes

* **proxy:** let Python 3.13+ tools connect to Anthropic through the clodex proxy ([#312](https://github.com/bman654/clodex/issues/312)) ([27808ba](https://github.com/bman654/clodex/commit/27808bac70faacea674949fb3101243ba6f69ac3))

## [2.18.8](https://github.com/bman654/clodex/compare/v2.18.7...v2.18.8) (2026-10-05)


### Bug Fixes

* **models:** stop extra aliases of a model falling back to a 200K context window ([#309](https://github.com/bman654/clodex/issues/309)) ([7ad8ae6](https://github.com/bman654/clodex/commit/7ad8ae652795c612b6d8d8cef60b2c654339f467))
* **opencode-go:** make DeepSeek V4.1 Flash answer again via the endpoint OpenCode documents ([#310](https://github.com/bman654/clodex/issues/310)) ([14eee0d](https://github.com/bman654/clodex/commit/14eee0dc561b09bf86e3575d97bd021e5d3e94bb))

## [2.18.7](https://github.com/bman654/clodex/compare/v2.18.6...v2.18.7) (2026-09-30)


### Bug Fixes

* **providers:** allow self-hosted model servers reached over Tailscale or HTTPS on your LAN ([#305](https://github.com/bman654/clodex/issues/305)) ([9de5845](https://github.com/bman654/clodex/commit/9de5845cace41496e22a32bb4989c3598538fb3d))
* **providers:** let servers added without an API key refresh their model list ([#306](https://github.com/bman654/clodex/issues/306)) ([c320aef](https://github.com/bman654/clodex/commit/c320aef015b702ada971c55f448e7aa57e329d2b))

## [2.18.6](https://github.com/bman654/clodex/compare/v2.18.5...v2.18.6) (2026-09-30)


### Bug Fixes

* **models:** hide ChatGPT-plan models clodex's version cannot use yet, so requests don't fail ([#303](https://github.com/bman654/clodex/issues/303)) ([76e69da](https://github.com/bman654/clodex/commit/76e69da81c1f49c031349e1e1adc212f93983fdc))

## [2.18.5](https://github.com/bman654/clodex/compare/v2.18.4...v2.18.5) (2026-09-30)


### Bug Fixes

* **models:** add GPT-6 Luna on OpenCode Go and stop GPT-6.1 Sol failing on ChatGPT plans ([#300](https://github.com/bman654/clodex/issues/300)) ([0674978](https://github.com/bman654/clodex/commit/0674978a11509bea88badf85670acdc7c7b80836))

## [2.18.4](https://github.com/bman654/clodex/compare/v2.18.3...v2.18.4) (2026-09-28)


### Bug Fixes

* **models:** keep each OpenRouter conversation on one provider to help reuse its prompt cache ([#294](https://github.com/bman654/clodex/issues/294)) ([c678fac](https://github.com/bman654/clodex/commit/c678faccbf6bf68eb3b7455d8871afc03de92cfc))

## [2.18.3](https://github.com/bman654/clodex/compare/v2.18.2...v2.18.3) (2026-09-27)


### Bug Fixes

* **reasoning:** keep a turn's reasoning when Claude Code recovers from a dropped stream ([#295](https://github.com/bman654/clodex/issues/295)) ([a179ba0](https://github.com/bman654/clodex/commit/a179ba0502d0ff50892bd6c0787e887f35670178))

## [2.18.2](https://github.com/bman654/clodex/compare/v2.18.1...v2.18.2) (2026-09-26)


### Bug Fixes

* **models:** show clodex models in /model when Claude Code gets its model list from Anthropic ([#291](https://github.com/bman654/clodex/issues/291)) ([5de5fec](https://github.com/bman654/clodex/commit/5de5fec431c53491620642cdae74ee5c4525a855))

## [2.18.1](https://github.com/bman654/clodex/compare/v2.18.0...v2.18.1) (2026-09-25)


### Bug Fixes

* **models:** call GPT-5.6 Sol and Terra as OpenAI expects when the model list can't load ([#282](https://github.com/bman654/clodex/issues/282)) ([c413fde](https://github.com/bman654/clodex/commit/c413fde7c7e482d6c506c9341cc1b170a9b303a1))
* **patch:** refuse to replace Claude Code on a Mac unless its signature verifies ([#284](https://github.com/bman654/clodex/issues/284)) ([add05c7](https://github.com/bman654/clodex/commit/add05c7e873b59ea37913e00fdf8dab0ea96357c))
* **proxy:** stop clodex from hanging when proxy settings loop back to itself ([#283](https://github.com/bman654/clodex/issues/283)) ([ee7fc06](https://github.com/bman654/clodex/commit/ee7fc0644d6cad6ba1bd163d6ecfe35a3b084edf))

## [2.18.0](https://github.com/bman654/clodex/compare/v2.17.0...v2.18.0) (2026-09-24)


### Features

* **vscode:** warn and print the fix when a Claude Code extension update hides clodex models ([#280](https://github.com/bman654/clodex/issues/280)) ([0b53171](https://github.com/bman654/clodex/commit/0b5317185a6eea372cd0df4bfbaaefcb739345ee))


### Bug Fixes

* **help:** stop the clodex claude --provider/--model example from failing by default ([#275](https://github.com/bman654/clodex/issues/275)) ([1484242](https://github.com/bman654/clodex/commit/1484242c3b3eedf20fd89f3be567635ef2993d81))
* **models:** hide unsupported ChatGPT-plan models to prevent repeated request failures ([#277](https://github.com/bman654/clodex/issues/277)) ([ac28ad4](https://github.com/bman654/clodex/commit/ac28ad466a975dc5eeed411b78cbaebfa7196b63))
* **oauth:** keep GPT-6 and Daybreak Blue usable after upgrading from an older model list ([#276](https://github.com/bman654/clodex/issues/276)) ([70c681e](https://github.com/bman654/clodex/commit/70c681e574d622958d58901ca59408a1b68f350a))
* **openai:** stop OpenAI models failing every turn after a Claude reply that used thinking ([#278](https://github.com/bman654/clodex/issues/278)) ([ca22d2b](https://github.com/bman654/clodex/commit/ca22d2bcd5e8ff3fbb7a2794026eaac2ab11612f))
* **openai:** warn API-key users when large prompts trigger higher prices ([#279](https://github.com/bman654/clodex/issues/279)) ([2d92b18](https://github.com/bman654/clodex/commit/2d92b18cd0065c90b36b0f2ee3be29436a9479d3))

## [2.17.0](https://github.com/bman654/clodex/compare/v2.16.0...v2.17.0) (2026-09-23)


### Features

* **models:** add GPT-6 Sol and Luna with their context limits and reasoning levels ([#266](https://github.com/bman654/clodex/issues/266)) ([b9c5613](https://github.com/bman654/clodex/commit/b9c56131c4c53732dde46de94ccac6e9ec209c53))


### Bug Fixes

* **oauth:** stop GPT-6 Sol and Luna failing every request on a ChatGPT plan ([#267](https://github.com/bman654/clodex/issues/267)) ([ebfacfe](https://github.com/bman654/clodex/commit/ebfacfe231c616ad156f0b56ce6a6b6616ed288e))

## [2.16.0](https://github.com/bman654/clodex/compare/v2.15.0...v2.16.0) (2026-09-21)


### Features

* **opencode-go:** add the Muse Spark models, which clodex could not reach before ([c68fa2a](https://github.com/bman654/clodex/commit/c68fa2a195192624ed232c87c21d699ddf838300))


### Bug Fixes

* **models:** let you raise the context window on a model whose provider publishes none ([#259](https://github.com/bman654/clodex/issues/259)) ([3e2e3df](https://github.com/bman654/clodex/commit/3e2e3df6b81b69c18a36fc198b4ec0a33dcd88e3))
* **proxy:** send web traffic through your HTTPS_PROXY so it works behind a corporate proxy ([be5f9a4](https://github.com/bman654/clodex/commit/be5f9a4d4530ed684246057f046e76b4224680d7))

## [2.15.0](https://github.com/bman654/clodex/compare/v2.14.1...v2.15.0) (2026-09-19)


### Features

* **providers:** add any OpenAI-compatible server, like OpenRouter, from providers add ([#255](https://github.com/bman654/clodex/issues/255)) ([ecd0c28](https://github.com/bman654/clodex/commit/ecd0c28db4ff2f17875e9fb665c0ef08468888ea))

## [2.14.1](https://github.com/bman654/clodex/compare/v2.14.0...v2.14.1) (2026-09-18)


### Bug Fixes

* **models:** stop a custom model alias from disappearing when its name matches other code ([#247](https://github.com/bman654/clodex/issues/247)) ([e55555f](https://github.com/bman654/clodex/commit/e55555fbac7ac66be59b26a7109b8358c1917a84))
* **openai:** stop the wasted failed request after each tool call on non-Anthropic models ([#252](https://github.com/bman654/clodex/issues/252)) ([4c373a1](https://github.com/bman654/clodex/commit/4c373a1de2eb16fcafb88481fb3471c0899dd75c))
* **proxy:** stop models from forgetting the conversation after a tool call ([#253](https://github.com/bman654/clodex/issues/253)) ([6d5b2bd](https://github.com/bman654/clodex/commit/6d5b2bd8afd97b9c56b3153de85039a33fa3afdf))

## [2.14.0](https://github.com/bman654/clodex/compare/v2.13.1...v2.14.0) (2026-09-17)


### Features

* **launch:** add a Windows launcher so the VS Code extension can run Claude through clodex ([#243](https://github.com/bman654/clodex/issues/243)) ([a3d8693](https://github.com/bman654/clodex/commit/a3d8693766f8068c3e7b42ec1d17ced8600d0726))
* **oauth:** log OpenAI usage limits to help diagnose depleted allowances ([#237](https://github.com/bman654/clodex/issues/237)) ([db43de6](https://github.com/bman654/clodex/commit/db43de60a3f7bd5754d6f4fdff23ea7dee3ecd1c))


### Bug Fixes

* **launch:** show clodex models in the VS Code extension picker on macOS and Linux ([#244](https://github.com/bman654/clodex/issues/244)) ([97073ce](https://github.com/bman654/clodex/commit/97073cebe2dcaedd8bb0237643cba0b86b3b1abf))
* **launch:** show clodex models in the VS Code extension picker on Windows ([#246](https://github.com/bman654/clodex/issues/246)) ([f61aca7](https://github.com/bman654/clodex/commit/f61aca7479a40dd8d0533a6fb150b85049392b72))
* **oauth:** keep conversations cached after tool calls with number or true/false options ([#242](https://github.com/bman654/clodex/issues/242)) ([41541ba](https://github.com/bman654/clodex/commit/41541ba97ca6e03c2b6cf6571df5457cd01ee54d))

## [2.13.1](https://github.com/bman654/clodex/compare/v2.13.0...v2.13.1) (2026-09-14)


### Bug Fixes

* **providers:** keep Node 26 requests working after a connection drops ([#239](https://github.com/bman654/clodex/issues/239)) ([59810d0](https://github.com/bman654/clodex/commit/59810d03a87d27cf274aca8cee55e95e53cf474a))

## [2.13.0](https://github.com/bman654/clodex/compare/v2.12.2...v2.13.0) (2026-09-14)


### Features

* **oauth:** keep parallel conversations cached instead of dropping them at a fixed limit ([#236](https://github.com/bman654/clodex/issues/236)) ([acade46](https://github.com/bman654/clodex/commit/acade463f315dd3a5f2969f666caf613bb335f4e)), closes [#222](https://github.com/bman654/clodex/issues/222)

## [2.12.2](https://github.com/bman654/clodex/compare/v2.12.1...v2.12.2) (2026-09-13)


### Bug Fixes

* **oauth:** stop resending the whole conversation uncached after an approved tool call ([#214](https://github.com/bman654/clodex/issues/214)) ([0369ea7](https://github.com/bman654/clodex/commit/0369ea7ac76b0023be40780373f08e0f3607d91a))
* **opencode-go:** make OpenCode Go models answer again and add DeepSeek V4.1 Flash ([#213](https://github.com/bman654/clodex/issues/213)) ([4295a39](https://github.com/bman654/clodex/commit/4295a399877801d4f84814f2d40ad93532355547))

## [2.12.1](https://github.com/bman654/clodex/compare/v2.12.0...v2.12.1) (2026-09-12)


### Bug Fixes

* **patch:** keep two Claude Code installs of one version from clobbering each other on restore ([#228](https://github.com/bman654/clodex/issues/228)) ([3581e39](https://github.com/bman654/clodex/commit/3581e3971817dff02ea87097bccbe43afd0d397a))
* **patch:** say which install clodex will patch when CLODEX_CLAUDE_PATH points elsewhere ([#227](https://github.com/bman654/clodex/issues/227)) ([fd11d76](https://github.com/bman654/clodex/commit/fd11d7614c433e037b9414fa15ce3b1880160c5d))
* **patch:** stop --restore from leaving claude unable to start on macOS ([#226](https://github.com/bman654/clodex/issues/226)) ([27c6cee](https://github.com/bman654/clodex/commit/27c6ceeb9fdc1b573ff557e8b74b839f031c3dc6))

## [2.12.0](https://github.com/bman654/clodex/compare/v2.11.7...v2.12.0) (2026-09-11)


### Features

* **oauth:** keep prompt caching when several subagents are given the same prompt ([#215](https://github.com/bman654/clodex/issues/215)) ([2967c95](https://github.com/bman654/clodex/commit/2967c9532196c519529f34793928bf473f39a805))

## [2.11.7](https://github.com/bman654/clodex/compare/v2.11.6...v2.11.7) (2026-09-11)


### Bug Fixes

* **oauth:** keep more cached conversations alive when many subagents run at once ([#221](https://github.com/bman654/clodex/issues/221)) ([a8b7fd8](https://github.com/bman654/clodex/commit/a8b7fd81f76df00244db45d533b8b871485f5ca8))
* **oauth:** keep prompt caching when many subagents start at the same moment ([#219](https://github.com/bman654/clodex/issues/219)) ([50f8dd3](https://github.com/bman654/clodex/commit/50f8dd38aba58e616c87314cfd98c6a693ea8079)), closes [#209](https://github.com/bman654/clodex/issues/209)
* **oauth:** restore prompt caching for parallel subagents on ChatGPT models ([#211](https://github.com/bman654/clodex/issues/211)) ([9bd5205](https://github.com/bman654/clodex/commit/9bd5205fe87c45be0e8739f57928f64260819a8a))

## [2.11.6](https://github.com/bman654/clodex/compare/v2.11.5...v2.11.6) (2026-09-09)


### Bug Fixes

* **openai:** stop tools with unusual regexes from failing every request in the session ([#203](https://github.com/bman654/clodex/issues/203)) ([d8767b5](https://github.com/bman654/clodex/commit/d8767b5f33d19c826fc2ab5541f298d2f12c8c32))
* **patch:** explain incomplete Claude Code installs so users can repair them ([#206](https://github.com/bman654/clodex/issues/206)) ([759ffff](https://github.com/bman654/clodex/commit/759ffff50831b0820d38643504ad2f6efcd14cdc))
* **patch:** refuse to restore Claude Code from a backup that belongs to a different install ([2a511c4](https://github.com/bman654/clodex/commit/2a511c4f2035c94750659cfc2ed9ff58bdf2babe)), closes [#199](https://github.com/bman654/clodex/issues/199)

## [2.11.5](https://github.com/bman654/clodex/compare/v2.11.4...v2.11.5) (2026-09-09)


### Bug Fixes

* **openai:** keep Artifact tools working on OpenAI models instead of failing every request ([#195](https://github.com/bman654/clodex/issues/195)) ([383729c](https://github.com/bman654/clodex/commit/383729c45b5ae4aedd5cf5429d8fe90c982aa6eb))
* **patch:** patch Claude Code installed with npm on Windows, instead of failing to detect it ([#201](https://github.com/bman654/clodex/issues/201)) ([10a61f6](https://github.com/bman654/clodex/commit/10a61f607c78e0925c376094379eb6eed0caa193))

## [2.11.4](https://github.com/bman654/clodex/compare/v2.11.3...v2.11.4) (2026-09-08)


### Bug Fixes

* **openai:** retry connection drops during thinking so agents can keep working ([#191](https://github.com/bman654/clodex/issues/191)) ([b314b38](https://github.com/bman654/clodex/commit/b314b38366034b2bb031393ad259b95cd3b216b0))

## [2.11.3](https://github.com/bman654/clodex/compare/v2.11.2...v2.11.3) (2026-09-07)


### Bug Fixes

* **voice:** restore dictation in proxy mode to prevent connection errors ([#188](https://github.com/bman654/clodex/issues/188)) ([7c9dc43](https://github.com/bman654/clodex/commit/7c9dc43a199904704d46f70b58d0749e223d9a3d))

## [2.11.2](https://github.com/bman654/clodex/compare/v2.11.1...v2.11.2) (2026-09-06)


### Bug Fixes

* **auth:** stop stalled OpenAI responses from hanging device-code sign-in ([132f4c0](https://github.com/bman654/clodex/commit/132f4c001b6d820ff463153fd5038085e6e2bbbe))
* **models:** time out a stalled OpenAI reply so refreshing your model list can't hang ([f3b7e99](https://github.com/bman654/clodex/commit/f3b7e9913c7a746ed5c371b71758bd7eb79850f1))
* **openai:** honor stated retry delays to improve rate-limit recovery ([d5e241b](https://github.com/bman654/clodex/commit/d5e241bad81006c7e5b09fd3527fc9add3a8bb7f))
* **openai:** retry instead of failing when an OpenAI connection drops mid-response ([#187](https://github.com/bman654/clodex/issues/187)) ([9c63a15](https://github.com/bman654/clodex/commit/9c63a155d2558a286fabf905000e52eda7d3f495))
* **openai:** reuse connections that free up while parallel agents wait, so prompts stay cached ([#185](https://github.com/bman654/clodex/issues/185)) ([6cc786f](https://github.com/bman654/clodex/commit/6cc786f03e526263ecdaa9566dfc39bfeb31ee22))
* **server:** cancel provider calls after clients disconnect to reduce wasted work ([#183](https://github.com/bman654/clodex/issues/183)) ([b8ad341](https://github.com/bman654/clodex/commit/b8ad341aa937096056d7e968434f7db3f186c815))

## [2.11.1](https://github.com/bman654/clodex/compare/v2.11.0...v2.11.1) (2026-09-05)


### Bug Fixes

* **context:** stop cutting 5% off the context window clodex reports ([#180](https://github.com/bman654/clodex/issues/180)) ([8399e2d](https://github.com/bman654/clodex/commit/8399e2d6cb8772395f8513a2534f0d6d1e748df3))

## [2.11.0](https://github.com/bman654/clodex/compare/v2.10.0...v2.11.0) (2026-09-04)


### Features

* **models:** add support for GPT-6 Astra and GPT Daybreak Blue ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))
* **models:** keep future OpenAI model families working without a clodex update ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))


### Bug Fixes

* **models:** apply new model settings without a manual provider refresh ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))
* **models:** show the effort selector for these models in patched Claude Code ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))
* **models:** stop GPT-6 Astra failing with an "upgrade to a newer Codex" error ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))
* **models:** warn when a large prompt crosses into a model's higher-priced band ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))
* **reasoning:** honor the effort level you pick on GPT-6 and Daybreak models ([1df736a](https://github.com/bman654/clodex/commit/1df736a6f48b15d259dddd957746c2c925f3b25b))

## [2.10.0](https://github.com/bman654/clodex/compare/v2.9.0...v2.10.0) (2026-09-04)


### Features

* **openai:** reduce the risk of rate-limit errors when many agents run at once ([#172](https://github.com/bman654/clodex/issues/172)) ([28be454](https://github.com/bman654/clodex/commit/28be454332169a220144387c9ad8b950f260e2e5))


### Bug Fixes

* **openai:** stop long sessions on OpenAI models dying with "Prompt is too long" ([#167](https://github.com/bman654/clodex/issues/167)) ([a6fddd9](https://github.com/bman654/clodex/commit/a6fddd9d087241326894adc29ff7dc46e8bb0040))

## [2.9.0](https://github.com/bman654/clodex/compare/v2.8.5...v2.9.0) (2026-09-04)


### Features

* **timeouts:** let you raise the 10-minute limit so long agent runs can finish ([#171](https://github.com/bman654/clodex/issues/171)) ([369930a](https://github.com/bman654/clodex/commit/369930a579932a89f85511b68e10596975297bf1))


### Bug Fixes

* **patch:** restore Claude Code patching on 2.1.260, broken on every platform ([#175](https://github.com/bman654/clodex/issues/175)) ([00f793a](https://github.com/bman654/clodex/commit/00f793af94dcfba1fdec6554581ead58a2147e16))

## [2.8.5](https://github.com/bman654/clodex/compare/v2.8.4...v2.8.5) (2026-09-02)


### Bug Fixes

* **patch:** refuse an unfamiliar Claude Code build instead of rewriting the wrong bytes ([#164](https://github.com/bman654/clodex/issues/164)) ([33c00d5](https://github.com/bman654/clodex/commit/33c00d5056eaf68e7b0e1774c76e0adc6cee0d57))

## [2.8.4](https://github.com/bman654/clodex/compare/v2.8.3...v2.8.4) (2026-09-01)


### Bug Fixes

* **patch:** restore Claude Code patching on 2.1.257, broken on every platform ([#159](https://github.com/bman654/clodex/issues/159)) ([d3c4873](https://github.com/bman654/clodex/commit/d3c4873c1d00bf77ff321de9a872b1dc8d31e467))
* **proxy:** report a broken NODE_EXTRA_CA_CERTS instead of silently ignoring it ([#160](https://github.com/bman654/clodex/issues/160)) ([70c4580](https://github.com/bman654/clodex/commit/70c45804a2fa77a43af6fa1d4233103b3464c8cb))
* **proxy:** retry a dropped Anthropic connection instead of failing the request ([#161](https://github.com/bman654/clodex/issues/161)) ([c3dd0bb](https://github.com/bman654/clodex/commit/c3dd0bb0685ee79f77264a4055a5b067a9673d25))

## [2.8.3](https://github.com/bman654/clodex/compare/v2.8.2...v2.8.3) (2026-08-27)


### Bug Fixes

* **openai:** let a garbled tool call be retried instead of run with invented arguments ([#156](https://github.com/bman654/clodex/issues/156)) ([0d96089](https://github.com/bman654/clodex/commit/0d960899321acf8d2fbb9ab0e451be2a7f3875db))
* **openai:** prevent nested agents from being forced into worktrees ([#153](https://github.com/bman654/clodex/issues/153)) ([47f9ae5](https://github.com/bman654/clodex/commit/47f9ae57f26d6531e1001b062126ae830eb812ac))

## [2.8.2](https://github.com/bman654/clodex/compare/v2.8.1...v2.8.2) (2026-08-26)


### Bug Fixes

* **auth:** stop blaming a closed browser when sign-in was completed in an older tab ([7812a78](https://github.com/bman654/clodex/commit/7812a78e832e61da51be60280853c48ba3277219))
* **auth:** stop blaming another sign-in when a busy port blocks browser sign-in ([0b239fa](https://github.com/bman654/clodex/commit/0b239fa20a7a34cdee76e72aa6a6b2605c40e19c))
* **patch:** restore patching on Claude Code 2.1.246, where the patch was lost or crashed claude ([6a3b627](https://github.com/bman654/clodex/commit/6a3b627eabad518c22aec1ab20afff3285a36a5c))

## [2.8.1](https://github.com/bman654/clodex/compare/v2.8.0...v2.8.1) (2026-08-25)


### Bug Fixes

* **patch:** restore custom model aliases on Claude Code 2.1.242 and newer ([#144](https://github.com/bman654/clodex/issues/144)) ([7775dd5](https://github.com/bman654/clodex/commit/7775dd5cbee47d4b1f5a860c5570d52035c0a6ba))

## [2.8.0](https://github.com/bman654/clodex/compare/v2.7.0...v2.8.0) (2026-08-23)


### Features

* **auth:** add browser sign-in for workspaces that disable device codes ([#141](https://github.com/bman654/clodex/issues/141)) ([6db13fa](https://github.com/bman654/clodex/commit/6db13fa2197b2e7ddea9f6196210fa9dd4babe8e))

## [2.7.0](https://github.com/bman654/clodex/compare/v2.6.3...v2.7.0) (2026-08-21)


### Features

* **models:** choose a context stop against a provider pricing boundary ([#131](https://github.com/bman654/clodex/issues/131)) ([6e14ba9](https://github.com/bman654/clodex/commit/6e14ba9f8d851ce81c35c06c39fd569bd0c0273c))

## [2.6.3](https://github.com/bman654/clodex/compare/v2.6.2...v2.6.3) (2026-08-21)


### Bug Fixes

* **patch:** restore patching on Claude Code 2.1.239 so model aliases and effort settings work again ([#135](https://github.com/bman654/clodex/issues/135)) ([8c7007c](https://github.com/bman654/clodex/commit/8c7007c869945c22b1764a2f29f52a4460f7bf27))

## [2.6.2](https://github.com/bman654/clodex/compare/v2.6.1...v2.6.2) (2026-08-21)


### Bug Fixes

* **patch:** restore your models in Claude Code 2.1.238's picker on ARM64 Linux and Windows ([#133](https://github.com/bman654/clodex/issues/133)) ([131907a](https://github.com/bman654/clodex/commit/131907a31440c1f80cadce4fa0db6bb9407e3fd4))

## [2.6.1](https://github.com/bman654/clodex/compare/v2.6.0...v2.6.1) (2026-08-18)


### Bug Fixes

* **patch:** keep your own local patch text intact when clodex patches Claude Code ([#128](https://github.com/bman654/clodex/issues/128)) ([af53204](https://github.com/bman654/clodex/commit/af532042ef106d2384bfe40c269349d92680bf00))
* **patch:** make clodex patch work again on Linux so model aliases and effort settings apply ([#126](https://github.com/bman654/clodex/issues/126)) ([24c86d3](https://github.com/bman654/clodex/commit/24c86d3a9a749d595d434c72362815e7a6425c55))

## [2.6.0](https://github.com/bman654/clodex/compare/v2.5.2...v2.6.0) (2026-08-13)


### Features

* **providers:** add OpenCode Go so you can use its 17 models in Claude Code ([c38e3c5](https://github.com/bman654/clodex/commit/c38e3c564f37d7213407f2f18583c79f99711c60))

## [2.5.2](https://github.com/bman654/clodex/compare/v2.5.1...v2.5.2) (2026-08-13)


### Bug Fixes

* **patch:** restore patching on Claude Code 2.1.231 so aliases and effort settings work again ([#122](https://github.com/bman654/clodex/issues/122)) ([80b3d16](https://github.com/bman654/clodex/commit/80b3d16d180348c138d83a7d9eb9f18efdc3115f))

## [2.5.1](https://github.com/bman654/clodex/compare/v2.5.0...v2.5.1) (2026-08-12)


### Bug Fixes

* **patch:** restore patching on Claude Code 2.1.228 so model aliases work again ([#118](https://github.com/bman654/clodex/issues/118)) ([e996623](https://github.com/bman654/clodex/commit/e996623db711e0b6aaf21a033a28bc46abfcdc3e))

## [2.5.0](https://github.com/bman654/clodex/compare/v2.4.0...v2.5.0) (2026-08-11)


### Features

* **auth:** add multi-account OAuth selection ([#98](https://github.com/bman654/clodex/issues/98)) ([1683b2c](https://github.com/bman654/clodex/commit/1683b2c3d1e0e6c5b1976f91395c8f53a4441d68))
* **oauth:** add service-tier fast mode ([#97](https://github.com/bman654/clodex/issues/97)) ([8a01696](https://github.com/bman654/clodex/commit/8a016962a0206f98e01cb4425767502b708b1608))


### Bug Fixes

* **launch:** deliver parent diagnostics that the Claude Code mute swallowed ([#112](https://github.com/bman654/clodex/issues/112)) ([9832c11](https://github.com/bman654/clodex/commit/9832c117002240a81a7a886dcd462b25ca022c63))
* **proxy:** honor outbound proxy for raw passthrough ([#92](https://github.com/bman654/clodex/issues/92)) ([f8d017c](https://github.com/bman654/clodex/commit/f8d017c92b06ba69528d4e8b594879c4c8ec669e))
* **proxy:** isolate bridge settings from child commands ([#78](https://github.com/bman654/clodex/issues/78)) ([f0a0b87](https://github.com/bman654/clodex/commit/f0a0b87614404744aae0ad74e8cf9ce85aabbc2d))

## [2.4.0](https://github.com/bman654/clodex/compare/v2.3.0...v2.4.0) (2026-08-10)


### Features

* **providers:** support mixed-protocol metadata ([067492f](https://github.com/bman654/clodex/commit/067492ff28d7d3166212754b53d24d406043a8fd))
* **providers:** support mixed-protocol metadata ([f2126c3](https://github.com/bman654/clodex/commit/f2126c3048161bf8c4da8e1693704c6cbf07b2ae))


### Bug Fixes

* **env:** bypass the proxy for the loopback gateway in endpoint mode ([#106](https://github.com/bman654/clodex/issues/106)) ([69f61ff](https://github.com/bman654/clodex/commit/69f61ffd01a50ab1d52bd371109ba013580ec22b))
* **transport:** classify usage-limit terminals ([#96](https://github.com/bman654/clodex/issues/96)) ([0b0018a](https://github.com/bman654/clodex/commit/0b0018a6c1799028d31b7462ca39a4fc379ed955))

## [2.3.0](https://github.com/bman654/clodex/compare/v2.2.2...v2.3.0) (2026-08-09)


### Features

* **oauth:** omitted-reasoning alignment and abandoned-head canary coverage ([#91](https://github.com/bman654/clodex/issues/91)) ([c0e6c04](https://github.com/bman654/clodex/commit/c0e6c04623cdbbb675c043e24d9b52aa26eb0baf))
* **oauth:** warn on stderr when the tool-argument strip rule forks ([#89](https://github.com/bman654/clodex/issues/89)) ([827215a](https://github.com/bman654/clodex/commit/827215a8dcbad8d0cfc1f3f59a8087a5df5dc97b))


### Bug Fixes

* **proxy:** make upstream retry budget configurable ([#82](https://github.com/bman654/clodex/issues/82)) ([f585c7b](https://github.com/bman654/clodex/commit/f585c7b47c9264b2cd4639de2deb23b4a19e84bd))
* **sdk:** strip the volatile Claude Code billing header on every translated route ([#93](https://github.com/bman654/clodex/issues/93)) ([db8d0cb](https://github.com/bman654/clodex/commit/db8d0cbafd0719a5a00160aab1be6dac4dd7db78))
* **transport:** replay control-only socket failures ([#83](https://github.com/bman654/clodex/issues/83)) ([7ff2114](https://github.com/bman654/clodex/commit/7ff2114e04a555e3d538fa10cd6a9de897c6b22b))

## [2.2.2](https://github.com/bman654/clodex/compare/v2.2.1...v2.2.2) (2026-08-07)


### Bug Fixes

* **oauth:** snapshot function_call arguments in the sanitized downstream shape ([#80](https://github.com/bman654/clodex/issues/80)) ([7c2d1fd](https://github.com/bman654/clodex/commit/7c2d1fdfe40d6cd61bcafebf6935bec6d13b81d7))

## [2.2.1](https://github.com/bman654/clodex/compare/v2.2.0...v2.2.1) (2026-08-07)


### Bug Fixes

* **patcher:** accept the 2.1.224 minified Agent-tool model enum shape ([#85](https://github.com/bman654/clodex/issues/85)) ([2ec0916](https://github.com/bman654/clodex/commit/2ec0916dfdf7d594b4ef4242a6b6c19091291d86))

## [2.2.0](https://github.com/bman654/clodex/compare/v2.1.9...v2.2.0) (2026-08-07)


### Features

* **patcher:** add opt-in local patch extensions ([#75](https://github.com/bman654/clodex/issues/75)) ([785871d](https://github.com/bman654/clodex/commit/785871d9c5741233f176f6f00b0f7d19f4d235b7))


### Bug Fixes

* **deps:** bump undici to 7.29.0 ([#76](https://github.com/bman654/clodex/issues/76)) ([54621d1](https://github.com/bman654/clodex/commit/54621d1406c86c6b3dd14f799b2e933258057e0a))

## [2.1.9](https://github.com/bman654/clodex/compare/v2.1.8...v2.1.9) (2026-08-02)


### Performance Improvements

* **oauth:** canonicalize conversation items once per request, not per head ([#73](https://github.com/bman654/clodex/issues/73)) ([7acc070](https://github.com/bman654/clodex/commit/7acc070003907c7bcafb815cb2e5754418913914))

## [2.1.8](https://github.com/bman654/clodex/compare/v2.1.7...v2.1.8) (2026-08-02)


### Bug Fixes

* **oauth:** match reasoning heads on the encrypted blob, and make the connection pools configurable ([#71](https://github.com/bman654/clodex/issues/71)) ([32a82c2](https://github.com/bman654/clodex/commit/32a82c29a99d32c3520e2c4e814af70f2fb5a942))

## [2.1.7](https://github.com/bman654/clodex/compare/v2.1.6...v2.1.7) (2026-08-02)


### Bug Fixes

* **oauth:** continue chains when a reasoning item carries empty content ([#69](https://github.com/bman654/clodex/issues/69)) ([5cdd063](https://github.com/bman654/clodex/commit/5cdd063159a4073ace55abfc7b88f7fa6a9e2ebd))

## [2.1.6](https://github.com/bman654/clodex/compare/v2.1.5...v2.1.6) (2026-07-29)


### Bug Fixes

* **oauth:** surface in-band request rejections instead of an empty 200 ([#67](https://github.com/bman654/clodex/issues/67)) ([d512065](https://github.com/bman654/clodex/commit/d5120656f9c80518f150bbf3193eb781f27d6df9))
* **reasoning:** suppress reasoning.summary for gpt-5.3-codex-spark ([#65](https://github.com/bman654/clodex/issues/65)) ([b455916](https://github.com/bman654/clodex/commit/b455916d117398ba0635f551180f899ec5a660be))
* recover provider message and status from mid-stream error frames ([#68](https://github.com/bman654/clodex/issues/68)) ([5b138e4](https://github.com/bman654/clodex/commit/5b138e4bf9390c610b578a294e697216f2bb8d49))

## [2.1.5](https://github.com/bman654/clodex/compare/v2.1.4...v2.1.5) (2026-07-27)


### Bug Fixes

* canonicalize aliases without unsafe fallback ([#59](https://github.com/bman654/clodex/issues/59)) ([5fec19a](https://github.com/bman654/clodex/commit/5fec19a1c399491259e25b5b34cf447f95fbd08d))
* **patcher:** include transform-set version in patch config hash ([#60](https://github.com/bman654/clodex/issues/60)) ([09f79ad](https://github.com/bman654/clodex/commit/09f79ad968dbd5b3d53c8b4d9a43b3d2cbe1011d))
* **patcher:** resolve claude version from the binary being patched ([#62](https://github.com/bman654/clodex/issues/62)) ([164be9d](https://github.com/bman654/clodex/commit/164be9d2ef99f4cd81473ebdf3a42818f2994cc2))
* preserve extended effort levels in patched clients ([#57](https://github.com/bman654/clodex/issues/57)) ([e61f972](https://github.com/bman654/clodex/commit/e61f9725d14784fffebf26add13c3cc6fa1945ec))

## [2.1.4](https://github.com/bman654/clodex/compare/v2.1.3...v2.1.4) (2026-07-27)


### Bug Fixes

* **adapter:** prevent cached input usage inflation ([#56](https://github.com/bman654/clodex/issues/56)) ([4d96f54](https://github.com/bman654/clodex/commit/4d96f5462c793fcf9e1677d07aedc8fe2cc954bd))
* **proxy:** reuse private adapter connections ([#54](https://github.com/bman654/clodex/issues/54)) ([6de7af9](https://github.com/bman654/clodex/commit/6de7af96b957630dc2a4ea1fc7cfdd7481501685))

## [2.1.3](https://github.com/bman654/clodex/compare/v2.1.2...v2.1.3) (2026-07-25)


### Bug Fixes

* **wrapper:** exec into claude so background pty resizes reach it ([#51](https://github.com/bman654/clodex/issues/51)) ([73661d6](https://github.com/bman654/clodex/commit/73661d672cdbc2d2f2ccdc1b808a3b80d4811338))

## [2.1.2](https://github.com/bman654/clodex/compare/v2.1.1...v2.1.2) (2026-07-25)


### Bug Fixes

* **auth:** make chunked credentials crash-safe ([#17](https://github.com/bman654/clodex/issues/17)) ([cae6db6](https://github.com/bman654/clodex/commit/cae6db6389bcae576ccc51f054937dfe4685b059))
* **wrapper:** retry transient listener checks ([#44](https://github.com/bman654/clodex/issues/44)) ([de233d8](https://github.com/bman654/clodex/commit/de233d8c00aa12c55405ad12b9e9740988e8ee38))

## [2.1.1](https://github.com/bman654/clodex/compare/v2.1.0...v2.1.1) (2026-07-24)


### Bug Fixes

* **logging:** attribute proxy transport failures ([#43](https://github.com/bman654/clodex/issues/43)) ([5bff8dd](https://github.com/bman654/clodex/commit/5bff8ddb05c1fbd15760ea51791f71ac8eb94a77))

## [2.1.0](https://github.com/bman654/clodex/compare/v2.0.0...v2.1.0) (2026-07-24)


### Features

* **logging:** correlate response lifecycles ([#26](https://github.com/bman654/clodex/issues/26)) ([2de8cf8](https://github.com/bman654/clodex/commit/2de8cf8393f1f4bba867a05a0f22cec03acd6597))


### Bug Fixes

* **routing:** prevent configured route bypasses ([#10](https://github.com/bman654/clodex/issues/10)) ([383f464](https://github.com/bman654/clodex/commit/383f46461ddea28ee42e63bf6c52b1507f4ab4c5))

## [2.0.0](https://github.com/bman654/clodex/compare/v1.3.0...v2.0.0) (2026-07-24)


### ⚠ BREAKING CHANGES

* remove legacy ~/.relay-ai migration support ([#37](https://github.com/bman654/clodex/issues/37))

### Features

* remove legacy ~/.relay-ai migration support ([#37](https://github.com/bman654/clodex/issues/37)) ([6a7b5cf](https://github.com/bman654/clodex/commit/6a7b5cf35552b042a5b7b1b555be7c4eb51ec7d8))


### Bug Fixes

* **config:** serialize and atomically write preferences ([#40](https://github.com/bman654/clodex/issues/40)) ([e653d89](https://github.com/bman654/clodex/commit/e653d8939ce3244e50d65f0993579df156b02afd))
* **oauth:** treat websocket_connection_limit_reached as a retryable limit ([#38](https://github.com/bman654/clodex/issues/38)) ([32c1f7b](https://github.com/bman654/clodex/commit/32c1f7b552a20869e0a08ba79de09b5c1a1e1143))
* **providers:** reconcile credential cleanup for interactive hub mutations ([#39](https://github.com/bman654/clodex/issues/39)) ([102e496](https://github.com/bman654/clodex/commit/102e496a4b7c11430f4c215ccc9b218d19e5f020))
* **trace:** redact resolved credentials from trace logs by value ([#35](https://github.com/bman654/clodex/issues/35)) ([46d4818](https://github.com/bman654/clodex/commit/46d4818afdd9285c5beec66e31dc39089b1f61f0))

## [1.3.0](https://github.com/bman654/clodex/compare/v1.2.2...v1.3.0) (2026-07-24)


### Features

* **logging:** record proxy process lifecycle ([#30](https://github.com/bman654/clodex/issues/30)) ([495684c](https://github.com/bman654/clodex/commit/495684c63544c8d7b74ece0041585554157de427))


### Bug Fixes

* **auth:** make credential cleanup crash-safe ([#15](https://github.com/bman654/clodex/issues/15)) ([9657038](https://github.com/bman654/clodex/commit/96570383c82d0e92298909c1b6c75a28820335dd))
* **auth:** recover once from rejected access tokens ([#16](https://github.com/bman654/clodex/issues/16)) ([f9272d6](https://github.com/bman654/clodex/commit/f9272d60adafdf904f97ddae06f910bfd93b706b))
* **oauth:** map upstream 403 throttle to retryable 429 ([#33](https://github.com/bman654/clodex/issues/33)) ([303db6e](https://github.com/bman654/clodex/commit/303db6eb8bffd15004c0b69105cfe3cf95e22572))
* **transport:** retry pre-frame websocket failures ([#29](https://github.com/bman654/clodex/issues/29)) ([8485e1c](https://github.com/bman654/clodex/commit/8485e1c757cf8c23d9ceaa215977871dacda191b))

## [1.2.2](https://github.com/bman654/clodex/compare/v1.2.1...v1.2.2) (2026-07-23)


### Bug Fixes

* **auth:** enforce anonymous credential boundaries ([#21](https://github.com/bman654/clodex/issues/21)) ([d4ec9e2](https://github.com/bman654/clodex/commit/d4ec9e2b02f5203efad77eb21cf735c13feab8a0))
* **server:** wait for listener readiness ([#23](https://github.com/bman654/clodex/issues/23)) ([77ae2bf](https://github.com/bman654/clodex/commit/77ae2bf57e92dce4adb61efe4be3b79323b060d8))

## [1.2.1](https://github.com/bman654/clodex/compare/v1.2.0...v1.2.1) (2026-07-23)


### Bug Fixes

* **patcher:** pin node-gyp-build directly to unbreak fresh installs ([94aeab8](https://github.com/bman654/clodex/commit/94aeab8910d93da8dc3fa1dd0402b24b1faa3601))

## [1.2.0](https://github.com/bman654/clodex/compare/v1.1.0...v1.2.0) (2026-07-22)


### Features

* **auth:** harden credential and registry handling ([#8](https://github.com/bman654/clodex/issues/8)) ([502450c](https://github.com/bman654/clodex/commit/502450c42c4a6359307853a86dd5a33ed0aa5980))


### Bug Fixes

* **adapter:** deliver tool_result images as vision parts instead of base64 text ([#22](https://github.com/bman654/clodex/issues/22)) ([ac48a3b](https://github.com/bman654/clodex/commit/ac48a3b50ed8a6e58f6433ec8a64ba939036b776))

## [1.1.0](https://github.com/bman654/clodex/compare/v1.0.4...v1.1.0) (2026-07-21)


### Features

* **wrapper:** add opt-in readiness enforcement ([#12](https://github.com/bman654/clodex/issues/12)) ([e590981](https://github.com/bman654/clodex/commit/e5909812cfef7110c800aa39e1cf037df403815a))


### Bug Fixes

* **transport:** isolate connections by credential ([#9](https://github.com/bman654/clodex/issues/9)) ([b770db6](https://github.com/bman654/clodex/commit/b770db6fb6f406a0b18919e8e297c123ed612526))
* **transport:** terminate rejected connection upgrades ([#11](https://github.com/bman654/clodex/issues/11)) ([904b077](https://github.com/bman654/clodex/commit/904b07731c6440c6f9c81daa7ac6d3d67e41061e))

## [1.0.4](https://github.com/bman654/clodex/compare/v1.0.3...v1.0.4) (2026-07-20)


### Bug Fixes

* **proxy:** keepalive pings while buffering tool-call args to survive client idle abort ([ede161e](https://github.com/bman654/clodex/commit/ede161e9ecbb9e11a01c713bdd5ceafd51203ebf))

## [1.0.3](https://github.com/bman654/clodex/compare/v1.0.2...v1.0.3) (2026-07-20)


### Bug Fixes

* **adapter:** strip null/empty-array filler from optional tool params ([105dde5](https://github.com/bman654/clodex/commit/105dde5ef6b62e72bdddaffcf2109fa1ab13c1ab))

## [1.0.2](https://github.com/bman654/clodex/compare/v1.0.1...v1.0.2) (2026-07-20)


### Bug Fixes

* **test:** wait for terminal log event in http-proxy passthrough test to fix CI flake ([b683631](https://github.com/bman654/clodex/commit/b68363166b92a805f468760bec4a92d215122829))

## [1.0.1](https://github.com/bman654/clodex/compare/v1.0.0...v1.0.1) (2026-07-20)


### Bug Fixes

* **patcher:** replace unpinned npx tweakcc with pinned programmatic API ([bfb626f](https://github.com/bman654/clodex/commit/bfb626fd0afeeeec4e6715d2fd9a8fd85cb4ae5f))

## [1.0.0](https://github.com/bman654/clodex/compare/v0.1.1...v1.0.0) (2026-07-20)


### Documentation

* refine README wording and add proxy/agents tips ([614ea7d](https://github.com/bman654/clodex/commit/614ea7d7daf7e0a58eaa5c7341ad5e42c86751ef))

## [0.1.1](https://github.com/bman654/clodex/compare/v0.1.0...v0.1.1) (2026-07-20)


### Features

* **patch:** make short aliases the model identity and use real model labels ([1eda5f1](https://github.com/bman654/clodex/commit/1eda5f17468b9d71018c39e30f309f12e9faa444))
* **server:** multi-server discovery, --no-discovery opt-out, endpoint alias resolution ([cfe91f5](https://github.com/bman654/clodex/commit/cfe91f5ed08af0ebc36d150e2d8d67d44309d549))

## [0.1.0] - 2026-07-19

Initial release of **clodex**, a fork of the original relay-ai project, heavily modified and streamlined to do one thing: bridge Claude Code to OpenAI models (OpenAI API key and ChatGPT/Codex-plan OAuth). The full relay-ai commit history is preserved in this repository.

### Kept from relay-ai (battle-tested subsystems, unchanged)

- Anthropic ↔ OpenAI translation through the Vercel AI SDK adapter, including prompt-cache breakpoint mapping and cache-token accounting.
- ChatGPT/Codex OAuth Responses WebSocket continuation (`previous_response_id` incremental input with exact-prefix chain heads and safe full-context fallback).
- Endpoint bridge mode (local Anthropic-format gateway + `ANTHROPIC_BASE_URL`) with the multi-route favorites switch menu.
- Proxy bridge mode (selective `api.anthropic.com` MITM) with the alias response-model echo that keeps Claude Code's auto-compaction working.
- Favorites/alias management (`clodex models`) and the foreground gateway (`clodex server`, endpoint + proxy modes, `--port`).

### New in the fork

- Rebrand: `clodex` binary/package, `~/.clodex` config home (`CLODEX_HOME` override), `clodex:` model-id prefix, `clodex` keychain service — with silent one-time migration from legacy `~/.relay-ai` config and `relay-ai` keychain entries (legacy data is never modified).
- `clodex patch` — first-class Claude Code binary patcher built on tweakcc: bakes favorites + aliases into the binary (model validation, `/model` listing, alias resolution, real context windows), with a pristine per-version backup, a staleness manifest, a concurrency lock, and `--restore`.
- Launch-time patch freshness check in `clodex claude` (interactive y/N offer; non-blocking notice when non-interactive).
- Per-command bridge-mode defaults: `--endpoint`/`--proxy` select the mode for one run; `--save-mode` persists it as that command's default; bare runs default to proxy mode.

### Removed relative to relay-ai

All non-Claude-Code launch targets and non-OpenAI providers: the web UI, Codex/ChatGPT app and Gemini CLI launchers, Antigravity gateway, Claude Desktop setup, Vertex mode, OpenCode/Zen/Go backends and subscription tiers, and all other provider registries/templates.
