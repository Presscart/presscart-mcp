## [1.12.2](https://github.com/Presscart/presscart-mcp/compare/v1.12.1...v1.12.2) (2027-01-01)


### Bug Fixes

* **mcp:** auto-resolve single-team accounts when team_id or team_slug is omitted ([#67](https://github.com/Presscart/presscart-mcp/issues/67)) ([7e65550](https://github.com/Presscart/presscart-mcp/commit/7e6555009f57ecbeed207bc671b7bcb1c709708a))

## [1.12.1](https://github.com/Presscart/presscart-mcp/compare/v1.12.0...v1.12.1) (2027-01-01)


### Bug Fixes

* **registry:** keep server.json description within 100-char MCP registry limit ([#66](https://github.com/Presscart/presscart-mcp/issues/66)) ([1c78599](https://github.com/Presscart/presscart-mcp/commit/1c78599366643b3d8cfa564cd3a68b9e56d95bee))

# [1.12.0](https://github.com/Presscart/presscart-mcp/compare/v1.11.0...v1.12.0) (2026-12-31)


### Features

* **plugins:** add multi-client Claude, Cursor, and Codex plugin marketplace with OpenSEO gap-to-placement skills ([#65](https://github.com/Presscart/presscart-mcp/issues/65)) ([ec5969d](https://github.com/Presscart/presscart-mcp/commit/ec5969d2d20c135dcfdd0641a1b72e335ae94ad5))

# [1.11.0](https://github.com/Presscart/presscart-mcp/compare/v1.10.0...v1.11.0) (2026-12-30)


### Features

* **mcp:** enable claude-directory profile in prod and update registry description ([#64](https://github.com/Presscart/presscart-mcp/issues/64)) ([7d10cca](https://github.com/Presscart/presscart-mcp/commit/7d10cca230fc9fa0a45ab2864379d4dab8333714))

# [1.10.0](https://github.com/Presscart/presscart-mcp/compare/v1.9.0...v1.10.0) (2026-12-30)


### Features

* **visibility:** add suggest_visibility_prompts and directory visibility tools ([#62](https://github.com/Presscart/presscart-mcp/issues/62)) ([563ea64](https://github.com/Presscart/presscart-mcp/commit/563ea649ac5b703122cf4bf90cae5acaf5b64329))

# [1.9.0](https://github.com/Presscart/presscart-mcp/compare/v1.8.2...v1.9.0) (2026-12-30)


### Features

* **mcp:** add onboarding, publisher enrollment, profile creation, and order quoting tools ([#54](https://github.com/Presscart/presscart-mcp/issues/54)) ([753f6f9](https://github.com/Presscart/presscart-mcp/commit/753f6f9c6003e3801716452ef69dc0341c488366))

## [1.8.2](https://github.com/Presscart/presscart-mcp/compare/v1.8.1...v1.8.2) (2026-12-30)


### Bug Fixes

* **mcp:** link media-list NDA guidance to /marketplace deep link instead of nonexistent team path ([#61](https://github.com/Presscart/presscart-mcp/issues/61)) ([f625d7e](https://github.com/Presscart/presscart-mcp/commit/f625d7ea8272950777c22b97a20e8d3b68e6b1c3))

## [1.8.1](https://github.com/Presscart/presscart-mcp/compare/v1.8.0...v1.8.1) (2026-12-30)


### Bug Fixes

* **mcp:** include business and individual buyer teams in media-list NDA guidance ([#60](https://github.com/Presscart/presscart-mcp/issues/60)) ([df15418](https://github.com/Presscart/presscart-mcp/commit/df15418ba228efbad0338025cf99e41f2afa8adb))

# [1.8.0](https://github.com/Presscart/presscart-mcp/compare/v1.7.0...v1.8.0) (2026-12-23)


### Features

* **mcp:** add AI Visibility overview, gaps, citations and wave tools ([#57](https://github.com/Presscart/presscart-mcp/issues/57)) ([8732466](https://github.com/Presscart/presscart-mcp/commit/873246669235449d4d18ef430163d3dd4d12ec20))
* **tools:** add publisher outlet publishing schedule MCP tools (PRE-1944) ([#55](https://github.com/Presscart/presscart-mcp/issues/55)) ([fc85bd4](https://github.com/Presscart/presscart-mcp/commit/fc85bd472f16c9ee2eebdc6b4dc3472c57bd4698))

# [1.7.0](https://github.com/Presscart/presscart-mcp/compare/v1.6.0...v1.7.0) (2026-12-16)


### Bug Fixes

* **api:** keep 409 reasons to allowlisted order identifiers ([#33](https://github.com/Presscart/presscart-mcp/issues/33)) ([fba3672](https://github.com/Presscart/presscart-mcp/commit/fba3672f5b5cef7a5931a56054f2bec17847b808))
* **cloudflare:** route Presscart API via Service Binding and add staging env ([#40](https://github.com/Presscart/presscart-mcp/issues/40)) ([90941cf](https://github.com/Presscart/presscart-mcp/commit/90941cf6a246d302d3a4fafa1d58b065365f80b7))
* **tools:** align placement types, optional is_indexed, and advisory compliance with API v2.11.5 ([#51](https://github.com/Presscart/presscart-mcp/issues/51)) ([eba281a](https://github.com/Presscart/presscart-mcp/commit/eba281aa938ab7e2fd025821b29abc4d9eb65988))
* **tools:** correct five publisher and order tool answers found in production ([#30](https://github.com/Presscart/presscart-mcp/issues/30)) ([c5f11a5](https://github.com/Presscart/presscart-mcp/commit/c5f11a58dfbe89103d14d77f270f7005096674c9))
* **tools:** send add_order_items_to_campaign in the API's groups shape ([#29](https://github.com/Presscart/presscart-mcp/issues/29)) ([767e333](https://github.com/Presscart/presscart-mcp/commit/767e33366a80bd4c911e7c2bee5dd94a917468cb))
* **tools:** surface 400 reasons and use item-level is_add_on ([#31](https://github.com/Presscart/presscart-mcp/issues/31)) ([93ba24f](https://github.com/Presscart/presscart-mcp/commit/93ba24fad4fe770165ede3cb0cf1ac7841c5d5df)), closes [presscart-mcp#26](https://github.com/presscart-mcp/issues/26)
* **tools:** warn against retrying paid orders and fix outlet status example ([#32](https://github.com/Presscart/presscart-mcp/issues/32)) ([8dab388](https://github.com/Presscart/presscart-mcp/commit/8dab3886c0b44f1fabe6f4582ea6246e130687d6))
* translate marketplace filters to backend params and surface media list access ([#47](https://github.com/Presscart/presscart-mcp/issues/47)) ([fc8937c](https://github.com/Presscart/presscart-mcp/commit/fc8937c39e630bf9a9260d237616fdb3025dfba1)), closes [#24](https://github.com/Presscart/presscart-mcp/issues/24) [#44](https://github.com/Presscart/presscart-mcp/issues/44) [#28](https://github.com/Presscart/presscart-mcp/issues/28) [#29](https://github.com/Presscart/presscart-mcp/issues/29) [#30](https://github.com/Presscart/presscart-mcp/issues/30) [#31](https://github.com/Presscart/presscart-mcp/issues/31) [presscart-mcp#26](https://github.com/presscart-mcp/issues/26) [#32](https://github.com/Presscart/presscart-mcp/issues/32) [#33](https://github.com/Presscart/presscart-mcp/issues/33) [#35](https://github.com/Presscart/presscart-mcp/issues/35) [#36](https://github.com/Presscart/presscart-mcp/issues/36) [#37](https://github.com/Presscart/presscart-mcp/issues/37) [#38](https://github.com/Presscart/presscart-mcp/issues/38) [#39](https://github.com/Presscart/presscart-mcp/issues/39) [#34](https://github.com/Presscart/presscart-mcp/issues/34)


### Features

* add PostHog MCP analytics, hot-path optimizations, invariant hardening, and PBT suite ([#36](https://github.com/Presscart/presscart-mcp/issues/36)) ([2c46063](https://github.com/Presscart/presscart-mcp/commit/2c46063ecb9a85620577ec9cddb7dc16cbc64636))
* **discovery:** add Glama, Cline, and Gemini CLI discovery manifests ([#34](https://github.com/Presscart/presscart-mcp/issues/34)) ([40facae](https://github.com/Presscart/presscart-mcp/commit/40facae94e559729ddc36e9bcea20b3306ab0096))
* migrate to MCP 2.0 stateless core and native Cloudflare Workers (Slice 3) ([#39](https://github.com/Presscart/presscart-mcp/issues/39)) ([2b9629a](https://github.com/Presscart/presscart-mcp/commit/2b9629aef7ce1c9cc44400b90c5d405a0bbdfb40))
* **tools:** add article compliance check tools ([#35](https://github.com/Presscart/presscart-mcp/issues/35)) ([09a036a](https://github.com/Presscart/presscart-mcp/commit/09a036a9561c3c75372b696cf3fff31d0a31d64a))
* **tools:** add Slice 1 Client & Publisher tools with strict Google Docs and niche guardrails ([#37](https://github.com/Presscart/presscart-mcp/issues/37)) ([8ed820b](https://github.com/Presscart/presscart-mcp/commit/8ed820b0499380b5791a1eefc0011694c05235c1))
* **tools:** add Slice 2 catalog, scoreboard, billing, swap, and compliance review tools ([#38](https://github.com/Presscart/presscart-mcp/issues/38)) ([a935f95](https://github.com/Presscart/presscart-mcp/commit/a935f95b4cb8cf912db4b5edaa35c3a3a594e51c))
* **tools:** replace marketplace listing tools with publications ([#49](https://github.com/Presscart/presscart-mcp/issues/49)) ([c128eb3](https://github.com/Presscart/presscart-mcp/commit/c128eb3c41d2ca7cb728c64e0f8bef5909040a3c))

# [1.6.0](https://github.com/Presscart/presscart-mcp/compare/v1.5.1...v1.6.0) (2026-12-15)


### Features

* **release:** ship staging (publication marketplace tools & media-list 403 guidance) to main ([#50](https://github.com/Presscart/presscart-mcp/issues/50)) ([c5eb510](https://github.com/Presscart/presscart-mcp/commit/c5eb51031d93078dd1f32a873533d61be11c367d)), closes [#28](https://github.com/Presscart/presscart-mcp/issues/28) [#29](https://github.com/Presscart/presscart-mcp/issues/29) [#30](https://github.com/Presscart/presscart-mcp/issues/30) [#31](https://github.com/Presscart/presscart-mcp/issues/31) [presscart-mcp#26](https://github.com/presscart-mcp/issues/26) [#32](https://github.com/Presscart/presscart-mcp/issues/32) [#33](https://github.com/Presscart/presscart-mcp/issues/33) [#35](https://github.com/Presscart/presscart-mcp/issues/35) [#36](https://github.com/Presscart/presscart-mcp/issues/36) [#37](https://github.com/Presscart/presscart-mcp/issues/37) [#38](https://github.com/Presscart/presscart-mcp/issues/38) [#39](https://github.com/Presscart/presscart-mcp/issues/39) [#34](https://github.com/Presscart/presscart-mcp/issues/34)

## [1.5.1](https://github.com/Presscart/presscart-mcp/compare/v1.5.0...v1.5.1) (2026-12-14)


### Bug Fixes

* **errors:** prevent upstream statusText and raw error leakage across boundaries ([#42](https://github.com/Presscart/presscart-mcp/issues/42)) ([2839bd6](https://github.com/Presscart/presscart-mcp/commit/2839bd6336cd0811c2f21e5f109f91600425bb40))
* **release:** keep registry version and Node pin locked to package.json ([#43](https://github.com/Presscart/presscart-mcp/issues/43)) ([2e043b1](https://github.com/Presscart/presscart-mcp/commit/2e043b114a7a9568be4543eaf986481ceef46fc3)), closes [#24](https://github.com/Presscart/presscart-mcp/issues/24)
* **security:** enforce safe path segments across tools and URL builders ([#41](https://github.com/Presscart/presscart-mcp/issues/41)) ([f1750f4](https://github.com/Presscart/presscart-mcp/commit/f1750f47dffca0a13fb2157130dafe3880cfee38))

# [1.5.0](https://github.com/Presscart/presscart-mcp/compare/v1.4.0...v1.5.0) (2026-12-07)


### Features

* **release:** ship staging (MCP 2.0) to main ([#44](https://github.com/Presscart/presscart-mcp/issues/44)) ([3b16a7d](https://github.com/Presscart/presscart-mcp/commit/3b16a7d52ac1932f2e7f49b61be62312b03f1302)), closes [#28](https://github.com/Presscart/presscart-mcp/issues/28) [#29](https://github.com/Presscart/presscart-mcp/issues/29) [#30](https://github.com/Presscart/presscart-mcp/issues/30) [#31](https://github.com/Presscart/presscart-mcp/issues/31) [presscart-mcp#26](https://github.com/presscart-mcp/issues/26) [#32](https://github.com/Presscart/presscart-mcp/issues/32) [#33](https://github.com/Presscart/presscart-mcp/issues/33) [#35](https://github.com/Presscart/presscart-mcp/issues/35) [#36](https://github.com/Presscart/presscart-mcp/issues/36) [#37](https://github.com/Presscart/presscart-mcp/issues/37) [#38](https://github.com/Presscart/presscart-mcp/issues/38) [#39](https://github.com/Presscart/presscart-mcp/issues/39) [#34](https://github.com/Presscart/presscart-mcp/issues/34)

# [1.4.0](https://github.com/Presscart/presscart-mcp/compare/v1.3.3...v1.4.0) (2026-11-17)


### Features

* **discovery:** serve the MCP Server Card at /mcp/server-card ([#23](https://github.com/Presscart/presscart-mcp/issues/23)) ([5f020bf](https://github.com/Presscart/presscart-mcp/commit/5f020bffa5d5b2ed0b55cd41724317f1e621a05a))

## [1.3.3](https://github.com/Presscart/presscart-mcp/compare/v1.3.2...v1.3.3) (2026-11-17)


### Bug Fixes

* **oauth:** map Supabase token errors to invalid_grant (PRE-1669) ([#27](https://github.com/Presscart/presscart-mcp/issues/27)) ([4e6c2aa](https://github.com/Presscart/presscart-mcp/commit/4e6c2aa5f56f15a0d1b1192491298bb33f0b4722))

## [1.3.2](https://github.com/Presscart/presscart-mcp/compare/v1.3.1...v1.3.2) (2026-10-30)


### Bug Fixes

* **tools:** clearer publisher tool errors found in staging QA (PRE-1414) ([#26](https://github.com/Presscart/presscart-mcp/issues/26)) ([70704f1](https://github.com/Presscart/presscart-mcp/commit/70704f151c061bbc59bf4924650da75de401ef51))

## [1.3.1](https://github.com/Presscart/presscart-mcp/compare/v1.3.0...v1.3.1) (2026-10-24)


### Bug Fixes

* **security:** bump Node runtime for CVE-2026-111497 (Brotli RCE) ([#24](https://github.com/Presscart/presscart-mcp/issues/24)) ([9841020](https://github.com/Presscart/presscart-mcp/commit/9841020bf1134a29d8796aaa397af13956d464b1))

# [1.3.0](https://github.com/Presscart/presscart-mcp/compare/v1.2.0...v1.3.0) (2026-10-21)


### Bug Fixes

* **openai-plugin:** skills never offer new purchases; reviewer prompts name the brand ([#21](https://github.com/Presscart/presscart-mcp/issues/21)) ([731767f](https://github.com/Presscart/presscart-mcp/commit/731767fc9f5db0f387ad452fa97254ff661479a4))


### Features

* **openai-plugin:** add listing URLs, logo and composer icon ([#22](https://github.com/Presscart/presscart-mcp/issues/22)) ([55d5ac4](https://github.com/Presscart/presscart-mcp/commit/55d5ac47cfa8de9f37f9732743b2fd6c09fbfad7))

# [1.2.0](https://github.com/Presscart/presscart-mcp/compare/v1.1.1...v1.2.0) (2026-10-20)


### Bug Fixes

* **directory:** encode every segment of article page links ([6af212e](https://github.com/Presscart/presscart-mcp/commit/6af212e7dde2677fe7096a6c7c54189d28511b99))
* **directory:** encode team slug in article page links ([85b8167](https://github.com/Presscart/presscart-mcp/commit/85b816704d0439ed5574c6efafb6459d74e7c7e5))
* **directory:** never return upstream status text from tool errors ([5aeb180](https://github.com/Presscart/presscart-mcp/commit/5aeb180c9bc1be4178279aaf4deea73f2b6d115e))
* **directory:** only return http(s) URLs from directory tools ([ac85d68](https://github.com/Presscart/presscart-mcp/commit/ac85d686cc373d7661b5a64168be54c98ee0b6ba))
* **directory:** reject dot-segment team slugs before calling the API ([8441728](https://github.com/Presscart/presscart-mcp/commit/84417289620c52c29b6f9cd2f439e1215120727f))
* **directory:** request outlet data for get_order ([b41254b](https://github.com/Presscart/presscart-mcp/commit/b41254b419d4a30806dc697af57ec24fb0d02e33))
* **directory:** validate team_slug before calling the API ([645c818](https://github.com/Presscart/presscart-mcp/commit/645c81869f192735fc4d7091dc8705f2e3eaa516))
* **http:** match directory routes and metadata paths exactly ([e874374](https://github.com/Presscart/presscart-mcp/commit/e874374108d839f8ee444c0ac53500bdfa70bbc6))
* **oauth:** directory routes accept only their own audience (PRE-1386) ([#17](https://github.com/Presscart/presscart-mcp/issues/17)) ([de3a385](https://github.com/Presscart/presscart-mcp/commit/de3a3853d951be4db44d001f8871c0fcd5eaf2ad)), closes [#910](https://github.com/Presscart/presscart-mcp/issues/910) [#910](https://github.com/Presscart/presscart-mcp/issues/910) [#910](https://github.com/Presscart/presscart-mcp/issues/910)
* **oauth:** stop advertising openid in direct-Supabase metadata (PRE-1397) ([#20](https://github.com/Presscart/presscart-mcp/issues/20)) ([079a815](https://github.com/Presscart/presscart-mcp/commit/079a815240d222fbd6c1fa1f9ffe20ee4d1248a6))
* **openai-plugin:** package the MCP server so Codex and ChatGPT load it (PRE-1388) ([#18](https://github.com/Presscart/presscart-mcp/issues/18)) ([77db3f7](https://github.com/Presscart/presscart-mcp/commit/77db3f7e2d2567a42da15c3998b422b6b0b9e456))
* **orders:** match camelCase and invoice/payment variants in the sanitizer ([e2e2ad6](https://github.com/Presscart/presscart-mcp/commit/e2e2ad6c7245651b7ac85c48801390af32ab4b11))
* **orders:** strip payment, Stripe, invoice and email fields from order tools ([5255520](https://github.com/Presscart/presscart-mcp/commit/525552039eea0f240b78237325b82fdf87fb5d05))


### Features

* **directory:** add allowlisting result builders with strict schemas ([59bd6cc](https://github.com/Presscart/presscart-mcp/commit/59bd6ccfe21282ec5b7b43953173411aff8bf4c8))
* **directory:** add directory profile policy and configuration ([b346720](https://github.com/Presscart/presscart-mcp/commit/b346720d524f7353c59f9445682f84d9f09a17cb))
* **directory:** get_user returns the account's display name (PRE-1388) ([#19](https://github.com/Presscart/presscart-mcp/issues/19)) ([99368f3](https://github.com/Presscart/presscart-mcp/commit/99368f3fe0a28c0a48fd5e8e5034de631d647399))
* **directory:** register Stage A read tools on directory MCP servers ([9a46d14](https://github.com/Presscart/presscart-mcp/commit/9a46d146522d83b5684744db3edcff900f7fc25b))
* **http:** mount directory MCP routes bound to their profile ([70fc258](https://github.com/Presscart/presscart-mcp/commit/70fc258b2d77028a9a724197a56ceeb01d9a2eed))
* **http:** serve the OpenAI apps domain challenge ([#15](https://github.com/Presscart/presscart-mcp/issues/15)) ([06c6e9e](https://github.com/Presscart/presscart-mcp/commit/06c6e9e739f86f6ede5c7a58a0b100676db98b98))
* **oauth:** accept several protected resources in the OAuth facade ([cf56bb8](https://github.com/Presscart/presscart-mcp/commit/cf56bb8e6b74027f95ce2e984091cf81421911c1))
* **oauth:** add per-resource bearer guards and directory audiences ([3054a81](https://github.com/Presscart/presscart-mcp/commit/3054a81537446fe3de52d9d340841ab91f4bda2b))
* **openai-plugin:** v0.2 connects to /mcp/openai (PRE-1388) ([#16](https://github.com/Presscart/presscart-mcp/issues/16)) ([5240e13](https://github.com/Presscart/presscart-mcp/commit/5240e1394c866a09af5fd31cdae3826dc7bc540e))

## [1.1.1](https://github.com/Presscart/presscart-mcp/compare/v1.1.0...v1.1.1) (2026-07-22)


### Bug Fixes

* **auth:** serve authorization server metadata on discovery aliases ([06aa189](https://github.com/Presscart/presscart-mcp/commit/06aa189871e36f26b3bda05c6d42812f407f942b))

# [1.1.0](https://github.com/Presscart/presscart-mcp/compare/v1.0.4...v1.1.0) (2026-07-21)


### Bug Fixes

* **auth:** accept the OIDC application_type field on registration ([e4f1de1](https://github.com/Presscart/presscart-mcp/commit/e4f1de12a15ff44f330c3cd5d84ecbc6de966996))
* **auth:** accept the OIDC prompt parameter on facade authorize ([0d68758](https://github.com/Presscart/presscart-mcp/commit/0d68758cf4044cde7786963b26fedc2a1e410e93))
* **auth:** align OAuth registration contracts ([ea2e231](https://github.com/Presscart/presscart-mcp/commit/ea2e2319d02584715734163c5a0ab6785cec367f))
* **auth:** complete portable OAuth refresh support ([699f1a0](https://github.com/Presscart/presscart-mcp/commit/699f1a0884ed27e9d495712a82e61217d7b72966))
* **auth:** harden OAuth facade request boundaries ([90de3bb](https://github.com/Presscart/presscart-mcp/commit/90de3bb83c50eecb7e01f9d1cc6d676c931aa4b2))
* **auth:** report canonical MCP resource ([d2d70e7](https://github.com/Presscart/presscart-mcp/commit/d2d70e7a6fa5949893fa6285a2039cb14d789b33))
* **auth:** require secure public OAuth URLs ([02a3550](https://github.com/Presscart/presscart-mcp/commit/02a35504d0f713ce03cabef509c86c1a226123f2))
* **auth:** share hosted OAuth route error handling ([441264c](https://github.com/Presscart/presscart-mcp/commit/441264cf5a32efc399099defb2f3932ae532a781))
* **auth:** validate DCR client secret consistency ([da1fc4c](https://github.com/Presscart/presscart-mcp/commit/da1fc4cf74f37f3aa4eeba231ddbfaf125fc2b55))
* **logs:** report idle MCP session cleanup at info level ([215650f](https://github.com/Presscart/presscart-mcp/commit/215650f5fa4b9d58af12e0b5f798294334b71884))


### Features

* **auth:** add stateless OAuth refresh translator ([0b5ed3e](https://github.com/Presscart/presscart-mcp/commit/0b5ed3ebcab22ee53a3d0c8da08f7f3a524cd8b1))
* **auth:** define OAuth facade protocol contract ([9fffe7b](https://github.com/Presscart/presscart-mcp/commit/9fffe7b5afaf7ec9aadb3852e6236e3082c2d01e))
* **auth:** support canonical and legacy MCP audiences ([7ea98d2](https://github.com/Presscart/presscart-mcp/commit/7ea98d2710f38bd5568004ba9fd87a6afaa2c710))
* **auth:** wire hosted OAuth refresh lifecycle ([9373be0](https://github.com/Presscart/presscart-mcp/commit/9373be0be73b3d81dbcc785403049e9684f27797))

## [1.0.4](https://github.com/Presscart/presscart-mcp/compare/v1.0.3...v1.0.4) (2026-06-30)


### Bug Fixes

* extend mcp session idle timeout ([6553dbe](https://github.com/Presscart/presscart-mcp/commit/6553dbedad68bc3b87e35a8c487f63fd40b31eb7))

## [1.0.3](https://github.com/Presscart/presscart-mcp/compare/v1.0.2...v1.0.3) (2026-06-29)


### Bug Fixes

* remove healthcheckPath from railway.json ([a87cf7c](https://github.com/Presscart/presscart-mcp/commit/a87cf7c6c73175904e393ea89dbba6d05c5005a2))

## [1.0.2](https://github.com/Presscart/presscart-mcp/compare/v1.0.1...v1.0.2) (2026-06-29)


### Bug Fixes

* remove healthcheckPath from railway.json ([a214c60](https://github.com/Presscart/presscart-mcp/commit/a214c603e2e7a185d57ce89544422c5c05324b69))

## [1.0.1](https://github.com/Presscart/presscart-mcp/compare/v1.0.0...v1.0.1) (2026-06-29)


### Bug Fixes

* **release:** avoid staging metadata commits ([fd47246](https://github.com/Presscart/presscart-mcp/commit/fd4724645a4d7c34370ba5238cf2637944232466))

# 1.0.0 (2026-06-29)


### Bug Fixes

* **articles:** return public article URLs in MCP ([f2af904](https://github.com/Presscart/presscart-mcp/commit/f2af9041a87062bd90a8811aa5a22e9274505b30))
* **http:** support Claude MCP connector preflight ([a45a132](https://github.com/Presscart/presscart-mcp/commit/a45a13276804bbace5fc2d55748e6a9cb6b76246))
* **mcp:** correct comments routes and publisher article links ([56571c4](https://github.com/Presscart/presscart-mcp/commit/56571c47a71ce5d212dc4f5c1e918594e880e25f))
* **mcp:** expose public user identity ([cd185c6](https://github.com/Presscart/presscart-mcp/commit/cd185c6b7dcfee07cca4edaa884d806ef885603d))
* **mcp:** guide writing add-on article flow ([f91d094](https://github.com/Presscart/presscart-mcp/commit/f91d094ab361059867cebe0de7d5b3b3f9bda50b))
* **mcp:** harden runtime error handling ([1b4ba23](https://github.com/Presscart/presscart-mcp/commit/1b4ba2322dd4cffc80ccdec3cb496b229cb64a09))
* **mcp:** hide internal auth config errors ([3e98bc1](https://github.com/Presscart/presscart-mcp/commit/3e98bc10949a19ab99b4d0ec78a63fc98ec92a14))
* **mcp:** improve tool discovery responses ([f41af68](https://github.com/Presscart/presscart-mcp/commit/f41af68ee73e075a68c38438c407ebf90f8c9d55))
* **mcp:** normalize product prices and whoami claims ([223b6ca](https://github.com/Presscart/presscart-mcp/commit/223b6ca96ebde5ac24a3c397b2875a3da3553d4e))
* **mcp:** prefer pro listing prices ([3a91294](https://github.com/Presscart/presscart-mcp/commit/3a9129488fb17cd1f58a51312dba910613939545))
* require outlet channel permissions ([f0d0785](https://github.com/Presscart/presscart-mcp/commit/f0d0785ef054c3826aa32b4b152f2d4b6f7fa623))
* **tools:** clarify mcp price output ([34e7564](https://github.com/Presscart/presscart-mcp/commit/34e7564acabdbc818ebfed3e9b616da3e62534ef))


### Features

* add campaign articles tool ([7cee349](https://github.com/Presscart/presscart-mcp/commit/7cee3496b45a6fead8bbb94ab8f975ecb3444b95))
* add marketplace location tools ([1da8ab9](https://github.com/Presscart/presscart-mcp/commit/1da8ab9d2c438a58e15090ff803e83eb33c515f8))
* add presscart mcp server ([f54c5da](https://github.com/Presscart/presscart-mcp/commit/f54c5da3e22ed753edca009c6907f6ab4649920f))
* add range filters for outlet search ([e2e699b](https://github.com/Presscart/presscart-mcp/commit/e2e699b4fa85f2ae0013491fbf56005f4e6f54d5))
* **campaigns:** add name-only campaign update tool ([954bb0c](https://github.com/Presscart/presscart-mcp/commit/954bb0ce3e00eb6a9225b300d6fd278825d521cc))
* **mcp:** add campaign content upload tools ([246d8bf](https://github.com/Presscart/presscart-mcp/commit/246d8bf2d4e3b39b92a0bac31666aac2ef94f6a3))
* **mcp:** add comment tools ([99502fd](https://github.com/Presscart/presscart-mcp/commit/99502fdd162b8974fc0b4542bbf689ff636b16af))
* **mcp:** add folder tools ([c7ee0d2](https://github.com/Presscart/presscart-mcp/commit/c7ee0d2a6a588922bf0a7fea9d322f1137f45ddd))
* **mcp:** add questionnaire template tool ([3fcf952](https://github.com/Presscart/presscart-mcp/commit/3fcf95207abceaa2c38b5c1cd3c32f1164206feb))
* **mcp:** add team discovery tool ([0f72951](https://github.com/Presscart/presscart-mcp/commit/0f729510a0fc93812613fec7514f60bec196c862))
* **mcp:** add tool metadata hints ([184fd44](https://github.com/Presscart/presscart-mcp/commit/184fd44e35fe8f17dbaf060aacf61f6f635297f0))
* **mcp:** rename checkout tool to create order ([6e2a9a3](https://github.com/Presscart/presscart-mcp/commit/6e2a9a389515f92cb6a1a0b06276d4367ee132a2))
* **oauth:** validate supabase mcp tokens ([0ee48c4](https://github.com/Presscart/presscart-mcp/commit/0ee48c45d20007c352c7501b7624ac61d9010ed9))
* **products:** add publisher product tools ([e34a852](https://github.com/Presscart/presscart-mcp/commit/e34a852377d854874fd8c69d8ab6d7835e0155c0))
* **tools:** add outlet channel tools ([22c6c9d](https://github.com/Presscart/presscart-mcp/commit/22c6c9ddcd409878c8728f913f5411c56b17fcc1))
* **tools:** add outlet management tools ([9944476](https://github.com/Presscart/presscart-mcp/commit/99444764f11937ebe86c2d4a9b853f12a4a3d34e))
* **tools:** add profile update tool ([a3b4a1f](https://github.com/Presscart/presscart-mcp/commit/a3b4a1f252355c4d0c3d8e683da53e8fadb43d47))
* **tools:** expose add-ons catalog ([69270cd](https://github.com/Presscart/presscart-mcp/commit/69270cd6e69776eaa363b316ab95354439ee2a49))
* use article comment routes ([ac607e8](https://github.com/Presscart/presscart-mcp/commit/ac607e8ef28083c832b14e5fe5badfccc07a87ee))

# Changelog

This file is generated by semantic-release.
