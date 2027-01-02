# Changelog

## [0.2.26](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.25...v0.2.26) (2027-01-02)


### Bug Fixes

* **apply:** ignore the command in a code block or quoted paragraph ([#283](https://github.com/arkwarden-io/arkwarden-refactor/issues/283)) ([9595300](https://github.com/arkwarden-io/arkwarden-refactor/commit/9595300fba7ec0a7b81e6575a8e4ed7cbd898372d7ef80c329426ba0b7b63401))
* **examples:** print the reason when Cloud refuses a workflow's session ([#284](https://github.com/arkwarden-io/arkwarden-refactor/issues/284)) ([4a4eed5](https://github.com/arkwarden-io/arkwarden-refactor/commit/4a4eed57d5827cebad805d09844d00b4f310fe9bd46ba4892a9b631241b205b5))
* **guardrails:** refuse new findings and fixes beyond the request at push ([#282](https://github.com/arkwarden-io/arkwarden-refactor/issues/282)) ([32e5064](https://github.com/arkwarden-io/arkwarden-refactor/commit/32e5064118e64469bf22e53736a8c8a451ff5c7666bafb3e9e1e44b68393f4fe))
* **log:** say which check refused a push when the log counts findings ([#285](https://github.com/arkwarden-io/arkwarden-refactor/issues/285)) ([6b06086](https://github.com/arkwarden-io/arkwarden-refactor/commit/6b060862aabd95a2f2ae2e8f2623d37b2a6f741e0bd1ef577a032859a957a710))
* **remediate:** refuse a run that starts from commits base_branch does not have ([#280](https://github.com/arkwarden-io/arkwarden-refactor/issues/280)) ([f9b6037](https://github.com/arkwarden-io/arkwarden-refactor/commit/f9b60377070d784b8d022d89a610ebc49333d068fe153c6259dec5403ef94bb4))
* **review:** stop counting existing findings as new when Checkov's output is read late ([#286](https://github.com/arkwarden-io/arkwarden-refactor/issues/286)) ([ef8c190](https://github.com/arkwarden-io/arkwarden-refactor/commit/ef8c1904e4971721d59e89345e8788e246dc99cc6d5e823792805f218225e64e))

## [0.2.25](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.24...v0.2.25) (2026-12-31)


### Features

* **refactor:** treat Trivy and Checkov as optional in tidy modes ([#277](https://github.com/arkwarden-io/arkwarden-refactor/issues/277)) ([c923d91](https://github.com/arkwarden-io/arkwarden-refactor/commit/c923d91cfad142b47b4d379ee3e54794254ace29ece6ebbab8d6204154b8b117))


### Bug Fixes

* **deps:** scan files that start with a byte order mark with Scan 0.1.15 ([#279](https://github.com/arkwarden-io/arkwarden-refactor/issues/279)) ([c8dd689](https://github.com/arkwarden-io/arkwarden-refactor/commit/c8dd6891c4c3b5acc0efa174b67f4c01fd648b00118576623d55936fae559971))
* refuse hidden blocks before a plan and report values known only after apply as inconclusive ([#278](https://github.com/arkwarden-io/arkwarden-refactor/issues/278)) ([c677412](https://github.com/arkwarden-io/arkwarden-refactor/commit/c67741286bb0218e5aee921a8d2776907a5f18044e03e04d4bce5b46751bb04e))
* **review:** refuse '[@arkwarden](https://github.com/arkwarden) apply' on the default branch unless push is enabled ([#275](https://github.com/arkwarden-io/arkwarden-refactor/issues/275)) ([3dabbbf](https://github.com/arkwarden-io/arkwarden-refactor/commit/3dabbbfac14e52d1b6bac4755b89251724c57fae552f61ad2f0ae65432a150ac))


### Documentation

* correct the data flow and equivalence statements in the README ([#276](https://github.com/arkwarden-io/arkwarden-refactor/issues/276)) ([c70e152](https://github.com/arkwarden-io/arkwarden-refactor/commit/c70e152aeea1b595f9eb0bd03f69feab271b9ca4f579e896d4054e7497fbe7f2))
* name the exact release in every documented workflow and update it with each release ([#274](https://github.com/arkwarden-io/arkwarden-refactor/issues/274)) ([4f0a775](https://github.com/arkwarden-io/arkwarden-refactor/commit/4f0a775256177db154bfe44276cf942e9a3f54024e16401c69b491ec543cd4ff))


### Build & Dependencies

* **deps-dev:** move glob to 15.0.20, past three security advisories ([#272](https://github.com/arkwarden-io/arkwarden-refactor/issues/272)) ([5439056](https://github.com/arkwarden-io/arkwarden-refactor/commit/5439056ea407ff337962e73f1abd2d2cd0236045d639d20ce502f5b3c94c5c8a))

## [0.2.24](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.23...v0.2.24) (2026-12-30)


### Bug Fixes

* **deps:** judge OpenTofu JSON files with Scan 0.1.14 and stop recommending npx inside a repository ([#271](https://github.com/arkwarden-io/arkwarden-refactor/issues/271)) ([c72912c](https://github.com/arkwarden-io/arkwarden-refactor/commit/c72912cf563fc703b504b54dae578104df4ea6bd6a410c8c96c1ab95d41760e7))
* **deps:** switch off named Git hooks, hide secret-named plan values and seal the tool cache ([#270](https://github.com/arkwarden-io/arkwarden-refactor/issues/270)) ([73e1d64](https://github.com/arkwarden-io/arkwarden-refactor/commit/73e1d64da087587f4346cceb7ec5c9d162d3e57dce35eb0c3fa32f842c0a282f))
* fail wildcard findings, clear fixed ones in Cloud and scan non-Terraform PRs for secrets ([#264](https://github.com/arkwarden-io/arkwarden-refactor/issues/264)) ([5249f55](https://github.com/arkwarden-io/arkwarden-refactor/commit/5249f55a14db3cfc638d6e33977873a92cd0fa2d8fb1c2e97c378f4c19981c35))
* hold file tools to real paths and refuse plans that read files or start programs ([#268](https://github.com/arkwarden-io/arkwarden-refactor/issues/268)) ([13dfb36](https://github.com/arkwarden-io/arkwarden-refactor/commit/13dfb36535478ae313874791b8652974cb01481d27a72aa501e03d5da012a435))
* scan changes to files the configuration reads and every pushed commit ([#265](https://github.com/arkwarden-io/arkwarden-refactor/issues/265)) ([8d1f218](https://github.com/arkwarden-io/arkwarden-refactor/commit/8d1f2187acce5a586c4300e4d4dc8eadc2eb43e0cebba5f3538a9f1d7aa020ec))


### Build & Dependencies

* **deps-dev:** move minimatch to 11.0.31, past its security advisory ([#269](https://github.com/arkwarden-io/arkwarden-refactor/issues/269)) ([db53773](https://github.com/arkwarden-io/arkwarden-refactor/commit/db53773e63b1e2eaada055714c29123f82aa77c232845a5c1da7c3312d26fff5))

## [0.2.23](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.22...v0.2.23) (2026-12-29)


### Bug Fixes

* **deps:** keep runner credentials and variables from the agent with the newest shared packages ([#263](https://github.com/arkwarden-io/arkwarden-refactor/issues/263)) ([b86fe02](https://github.com/arkwarden-io/arkwarden-refactor/commit/b86fe02d2f9c7393e2e1a3739656fe883bc134d22d934a01b4f2590ec5e86093))


### Documentation

* **limits:** name every branch prefix the open pull request limit counts ([#261](https://github.com/arkwarden-io/arkwarden-refactor/issues/261)) ([f41f680](https://github.com/arkwarden-io/arkwarden-refactor/commit/f41f680cb487d8da4c5081539e5cdc84fb1057b5faeec6fad3236411a1b5ea32))

## [0.2.22](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.21...v0.2.22) (2026-12-29)


### Features

* **guardrails:** label changes that weaken backup and recovery settings ([#255](https://github.com/arkwarden-io/arkwarden-refactor/issues/255)) ([e054ad2](https://github.com/arkwarden-io/arkwarden-refactor/commit/e054ad211b20e984035b56bdc6fc8617a54160ec2bb8d3490fc73cd4003c1e3b))
* **scan:** report recovery settings that are turned off or left out, with Scan 0.1.13 ([#260](https://github.com/arkwarden-io/arkwarden-refactor/issues/260)) ([22cd38e](https://github.com/arkwarden-io/arkwarden-refactor/commit/22cd38e191ba35f8c3e0cbadc7524bab9e33a0baa4dba661163efa87af696fea))


### Bug Fixes

* **evidence:** let a run push its evidence file, which the secret check took for a password ([#259](https://github.com/arkwarden-io/arkwarden-refactor/issues/259)) ([affc5eb](https://github.com/arkwarden-io/arkwarden-refactor/commit/affc5ebbafef38b7cd873edd05a3b9ca21a968bdf57a5411dfd250383e74fdc7))


### Documentation

* show the black and white logo in the README and make the Marketplace badge black ([#258](https://github.com/arkwarden-io/arkwarden-refactor/issues/258)) ([774f6ec](https://github.com/arkwarden-io/arkwarden-refactor/commit/774f6ecf45764c5c6112575de1a8ddb10d3d87ea8b7655064876e8c0add200a8))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.346 to 2.1.353 ([#251](https://github.com/arkwarden-io/arkwarden-refactor/issues/251)) ([f39de9a](https://github.com/arkwarden-io/arkwarden-refactor/commit/f39de9a69fae43f564c8249fa3571dc0c45c89cf189f85a5b8ce38f62c86c05c))
* **deps:** update the MCP client and four npm packages, and regenerate the licence notices ([#257](https://github.com/arkwarden-io/arkwarden-refactor/issues/257)) ([babff21](https://github.com/arkwarden-io/arkwarden-refactor/commit/babff2197b6cbe118d015b16f588b686f7cdd03d684689f1eff21ca43d0e4f9a))

## [0.2.21](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.20...v0.2.21) (2026-12-28)


### Bug Fixes

* let a resource move into a pinned registry module when the module's source confirms it ([#253](https://github.com/arkwarden-io/arkwarden-refactor/issues/253)) ([323a36e](https://github.com/arkwarden-io/arkwarden-refactor/commit/323a36e8fd1389376114146a7c3bc99af36a4b43f57b76bc9c480986cbd91ffb))

## [0.2.20](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.19...v0.2.20) (2026-12-27)


### Features

* **comments:** link "via ArkWarden" in pull request comments to arkwarden.io ([#234](https://github.com/arkwarden-io/arkwarden-refactor/issues/234)) ([f5abf86](https://github.com/arkwarden-io/arkwarden-refactor/commit/f5abf86e7d71c4574000f512863e0e6aea0bf4af3170fde37ba8812fcf5d5f74))
* find secrets split across module inputs, module outputs and splats ([#233](https://github.com/arkwarden-io/arkwarden-refactor/issues/233)) ([c6e8e18](https://github.com/arkwarden-io/arkwarden-refactor/commit/c6e8e18b609a1a1c0ba8100f02e5722f6b9578d49e13f646003f5029727f6367))
* label ignore_changes edits needs-human and find secrets split across more places ([#231](https://github.com/arkwarden-io/arkwarden-refactor/issues/231)) ([f5902d6](https://github.com/arkwarden-io/arkwarden-refactor/commit/f5902d68bdd5889c71a5eb8061c46cd1d61d96ef96c343671d29ce96bf82045a))
* recommend which approved or verified modules cover the resources a task needs ([#244](https://github.com/arkwarden-io/arkwarden-refactor/issues/244)) ([c61e6f1](https://github.com/arkwarden-io/arkwarden-refactor/commit/c61e6f19a463338a70abf259fca19a6c55cdca5448ba4ace99d6f6c70a3e4324))
* start runs that write Terraform with the approved modules' inputs and an example call ([#239](https://github.com/arkwarden-io/arkwarden-refactor/issues/239)) ([9e130e2](https://github.com/arkwarden-io/arkwarden-refactor/commit/9e130e2c73f95ad7f062f4538d3cd6c5b8bbf31049e6e0b4273961082e174a77))
* use the organisation's approved modules, and only verified registry modules by default ([#241](https://github.com/arkwarden-io/arkwarden-refactor/issues/241)) ([5adf05b](https://github.com/arkwarden-io/arkwarden-refactor/commit/5adf05b8f023601cbada02c86d39f24b6196c73edd5af0042a674d752c9bf07f))


### Bug Fixes

* count a finding a fix only silenced as still open ([#238](https://github.com/arkwarden-io/arkwarden-refactor/issues/238)) ([4efba71](https://github.com/arkwarden-io/arkwarden-refactor/commit/4efba71b1da9a8acb39ccf378b0612c33f703e70e2eb5a1ee43f440261c38bf9))
* **eval:** fail the detection check when a detection is lost or the check crashes ([#243](https://github.com/arkwarden-io/arkwarden-refactor/issues/243)) ([5ca151c](https://github.com/arkwarden-io/arkwarden-refactor/commit/5ca151c826c87a711332a0543c7b386934fa85d62831b61dc1b571a693fdf790))
* hold back a fix when a scanner config depends on a file outside the repository ([#240](https://github.com/arkwarden-io/arkwarden-refactor/issues/240)) ([b7221b6](https://github.com/arkwarden-io/arkwarden-refactor/commit/b7221b65b3669cc39338b33936e32ba0c47cc3962ff635cfd78dec7234bbb4f5))
* refuse secrets, downgrades and hidden major bumps the push guards let through ([#235](https://github.com/arkwarden-io/arkwarden-refactor/issues/235)) ([df4de24](https://github.com/arkwarden-io/arkwarden-refactor/commit/df4de24defeb5909d52350ce110dff0bf4cd7abb1b4306e1ce52264849edbfb1))
* review and guard Terraform under non-ASCII paths, and files that are renamed away ([#236](https://github.com/arkwarden-io/arkwarden-refactor/issues/236)) ([30b70f6](https://github.com/arkwarden-io/arkwarden-refactor/commit/30b70f6fcea3c1834acf2bf477263dd24d17fe2f0aa485c1cab8dd7ddd966e6a))
* revoke late GitHub tokens, wait for reviews still posting, and ride out short outages ([#237](https://github.com/arkwarden-io/arkwarden-refactor/issues/237)) ([bc863dc](https://github.com/arkwarden-io/arkwarden-refactor/commit/bc863dc98d1f4dc9a1d25175d4c68303d7dac1d433e54748c5618e3a27ab6500))

## [0.2.19](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.18...v0.2.19) (2026-12-26)


### Bug Fixes

* approve a pull request only on checks that passed on that commit ([#228](https://github.com/arkwarden-io/arkwarden-refactor/issues/228)) ([ffcf1a8](https://github.com/arkwarden-io/arkwarden-refactor/commit/ffcf1a8a83dd63e7a83ee96f7551897488c3c8d591dc1b179c24fd154913a36d))
* refuse a push that loses a guarded or stateful resource for Terraform or OpenTofu alone ([#229](https://github.com/arkwarden-io/arkwarden-refactor/issues/229)) ([7517f9a](https://github.com/arkwarden-io/arkwarden-refactor/commit/7517f9afb5b98d8bfede1b091d9c780aee2ea618aac39780a84d8c027e532a59))
* refuse a push whose secret is put together from locals or variable defaults ([#227](https://github.com/arkwarden-io/arkwarden-refactor/issues/227)) ([36abd56](https://github.com/arkwarden-io/arkwarden-refactor/commit/36abd56adf3766405a6090fc165f17d3851c8fde6fa6c58e78082ce14d52e519))
* refuse a push whose secret is spelled through HCL expressions, and create the pr branch checkout_pr reports ([#224](https://github.com/arkwarden-io/arkwarden-refactor/issues/224)) ([579ae48](https://github.com/arkwarden-io/arkwarden-refactor/commit/579ae48aea44c62439ca253b2c6e96e766cd76e17012f85500f0d88302ef25bc))
* scan for secrets with Betterleaks 2.0.3, through Scan 0.1.12 ([#230](https://github.com/arkwarden-io/arkwarden-refactor/issues/230)) ([a1e1972](https://github.com/arkwarden-io/arkwarden-refactor/commit/a1e19722cbc43e130c65b2064be2e2a3790aad696cb89885f14066ffadd00d66))

## [0.2.18](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.17...v0.2.18) (2026-12-25)


### Bug Fixes

* ask for a read-only contents token in runs that cannot write code ([#222](https://github.com/arkwarden-io/arkwarden-refactor/issues/222)) ([a44611a](https://github.com/arkwarden-io/arkwarden-refactor/commit/a44611ab852314a14d477861678e451c20b61b0b83a99bf39d04215ddaf2d135))

## [0.2.17](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.16...v0.2.17) (2026-12-25)


### Features

* check Anthropic Terraform provider risks in reviews, and fail early on an unusable output schema ([#219](https://github.com/arkwarden-io/arkwarden-refactor/issues/219)) ([a64178a](https://github.com/arkwarden-io/arkwarden-refactor/commit/a64178aa3edfe2a29ad19807cca7708d2cb695283b5c0dc82880ab1f744f273a))
* explain Cloud's refusal of a write token off the default branch ([#220](https://github.com/arkwarden-io/arkwarden-refactor/issues/220)) ([ac34b6a](https://github.com/arkwarden-io/arkwarden-refactor/commit/ac34b6ab1060ce9819235acff5cbeea272fd8b29cc600698938a7802a6565e5b))


### Bug Fixes

* **agents:** keep every call of a managed Claude run on its one model, and describe the inputs plainly ([#214](https://github.com/arkwarden-io/arkwarden-refactor/issues/214)) ([1313676](https://github.com/arkwarden-io/arkwarden-refactor/commit/1313676684c208112454448ed38bf1ddc06e202ac82064665f6eb71489f8ca70))
* **crosswalk:** name Cyber Essentials v3.3 (April 2026) as the mapped revision ([#215](https://github.com/arkwarden-io/arkwarden-refactor/issues/215)) ([b97ada1](https://github.com/arkwarden-io/arkwarden-refactor/commit/b97ada102262f3b0289c17759b5481e7312eda5a861842b0fa8353bf101fef74))
* keep findings of sources a scan could not read in full, and flag plan changes that redirect requests ([#218](https://github.com/arkwarden-io/arkwarden-refactor/issues/218)) ([8b1e7f1](https://github.com/arkwarden-io/arkwarden-refactor/commit/8b1e7f1aabebc56abcfbd785287cbd645057ccf600638edad23723b037fced93))
* require opt-in for free models on private repositories and say Not verified when a gate could not check ([#211](https://github.com/arkwarden-io/arkwarden-refactor/issues/211)) ([a212ceb](https://github.com/arkwarden-io/arkwarden-refactor/commit/a212ceb84bf00801091c13f7b1c7ac2773ebf314b88e2a8b31ea7ba9fd9973db))
* stop with Cloud's message when a repository has too many unused managed-model tokens ([#221](https://github.com/arkwarden-io/arkwarden-refactor/issues/221)) ([9bd7a7b](https://github.com/arkwarden-io/arkwarden-refactor/commit/9bd7a7babdbd2f4238db940c092b2167fc61f59ef3cca9c8262d921353fd6e63))


### Documentation

* write plain, short descriptions for the Action's inputs and outputs ([#213](https://github.com/arkwarden-io/arkwarden-refactor/issues/213)) ([573b72d](https://github.com/arkwarden-io/arkwarden-refactor/commit/573b72d7ff9d98e0d67185524b455742db6aee159f9686ad4ec84f1b83c3a8aa))


### Build & Dependencies

* **deps-dev:** bump six npm minor and patch dependencies and regenerate the third-party notices ([#217](https://github.com/arkwarden-io/arkwarden-refactor/issues/217)) ([98f66a7](https://github.com/arkwarden-io/arkwarden-refactor/commit/98f66a7a0e44f04291ae05afafff1e137cbb51006246c5c27aa47b09816c4c66))

## [0.2.16](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.15...v0.2.16) (2026-12-23)


### Features

* report the scanner's description of each finding ([#209](https://github.com/arkwarden-io/arkwarden-refactor/issues/209)) ([099a5e1](https://github.com/arkwarden-io/arkwarden-refactor/commit/099a5e12e441f7d4bfe6886391fd5c058c9dc72136c48d039d37cf45ca0a6855))

## [0.2.15](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.14...v0.2.15) (2026-12-23)


### Bug Fixes

* **deps:** update hono past the Host header advisory ([#202](https://github.com/arkwarden-io/arkwarden-refactor/issues/202)) ([38cfa37](https://github.com/arkwarden-io/arkwarden-refactor/commit/38cfa37340ace5b22ec5181bed8b265e7d67dee2c514f9cf81ee57f3e2005e82))
* **modes:** run refresh without a prompt, read refresh-only drift and keep cost runs going without infracost ([#208](https://github.com/arkwarden-io/arkwarden-refactor/issues/208)) ([c9e2262](https://github.com/arkwarden-io/arkwarden-refactor/commit/c9e2262c74afe03b5b92e2afb1a58a339184f860335a973402f7bb54070fc0a5))
* **review:** draw review diagrams with ArkWarden Diagram 0.2.4 and refuse breaking-change titles ([#200](https://github.com/arkwarden-io/arkwarden-refactor/issues/200)) ([0802cfd](https://github.com/arkwarden-io/arkwarden-refactor/commit/0802cfd1bf434667ba442eba0dacc659b28c603087e362d78ab39fbd5bc8de2c))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.339 to 2.1.346 ([#193](https://github.com/arkwarden-io/arkwarden-refactor/issues/193)) ([88391df](https://github.com/arkwarden-io/arkwarden-refactor/commit/88391df334c2164a06406401bbd2240c12cfa8b18357839f011e1157a405dea8))
* **deps:** update the npm dependencies ([#204](https://github.com/arkwarden-io/arkwarden-refactor/issues/204)) ([7e910f6](https://github.com/arkwarden-io/arkwarden-refactor/commit/7e910f6b37e3a2da04e8eefb44b98f2ff0ff5467fa5ecb8e3b11788da0743e9c))

## [0.2.14](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.13...v0.2.14) (2026-12-23)


### Bug Fixes

* **guardrails:** scan files .gitattributes hides, and require a move for every rekeyed instance ([#198](https://github.com/arkwarden-io/arkwarden-refactor/issues/198)) ([633e373](https://github.com/arkwarden-io/arkwarden-refactor/commit/633e373ff84294da5f4f12fbcc22db175097132dce7f0f344cd5886b1f9d2755))

## [0.2.13](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.12...v0.2.13) (2026-12-22)


### Features

* **models:** let Business and Enterprise runs use gateway-only models on the managed route ([#182](https://github.com/arkwarden-io/arkwarden-refactor/issues/182)) ([0dee590](https://github.com/arkwarden-io/arkwarden-refactor/commit/0dee5903217eed47b22b6ad6c6cde1d5578a9ff4bce69e858a75e2d9e25fa156))
* **report:** report the provider versions locked in the repository's .terraform.lock.hcl files ([#186](https://github.com/arkwarden-io/arkwarden-refactor/issues/186)) ([ef2897d](https://github.com/arkwarden-io/arkwarden-refactor/commit/ef2897d61b19aef8a858f5585a3ff1084dffcaf07a36640f94e33956d0a64563))
* **report:** send the Action version, harness, model source and provider, and runner with each run ([#183](https://github.com/arkwarden-io/arkwarden-refactor/issues/183)) ([7fc38fd](https://github.com/arkwarden-io/arkwarden-refactor/commit/7fc38fd5faa76027e908fff43fd2081fe3baae48d81b7be059dd2e2e84e75c7e))


### Bug Fixes

* **guardrails:** catch prefixed secrets and refuse unvalidated, formatting-only or orphaned generated changes ([#194](https://github.com/arkwarden-io/arkwarden-refactor/issues/194)) ([9323df9](https://github.com/arkwarden-io/arkwarden-refactor/commit/9323df90ef7d0624d37b9696b1b835b06e4676cfde9571396b82f197053b356c))
* **guardrails:** refuse count to for_each swaps without moved blocks, label a lost prevent_destroy needs-human and keep existing version upper bounds ([#197](https://github.com/arkwarden-io/arkwarden-refactor/issues/197)) ([dcfa963](https://github.com/arkwarden-io/arkwarden-refactor/commit/dcfa963d829966165dbc01bb72bf443e8e44de10db2c5b29295943b75ac26454))
* **guardrails:** refuse literal secrets in variable defaults, URLs and heredocs, and count tight = spacing as formatting ([#196](https://github.com/arkwarden-io/arkwarden-refactor/issues/196)) ([5bd1e5b](https://github.com/arkwarden-io/arkwarden-refactor/commit/5bd1e5b5d11902251b06f8c1af97de56ae4a69cb62590c9a624adc6f08c04aa0))
* **remediate:** ask a dispatched run for one pull request per concern, as each concern now has its own branch ([#190](https://github.com/arkwarden-io/arkwarden-refactor/issues/190)) ([a778c48](https://github.com/arkwarden-io/arkwarden-refactor/commit/a778c487c8293d037b362e82cf643e0d9f679eee3141caddb47189169920287d))
* **token:** explain why Cloud refuses a write installation token on a pull request ([#188](https://github.com/arkwarden-io/arkwarden-refactor/issues/188)) ([3402329](https://github.com/arkwarden-io/arkwarden-refactor/commit/340232951c47a8a1e29d588091af5b2703355ba15e1b63867689bd4c321a1af1))


### Documentation

* **examples:** pass the review's gate outputs to the gate script through env ([#187](https://github.com/arkwarden-io/arkwarden-refactor/issues/187)) ([eb93dec](https://github.com/arkwarden-io/arkwarden-refactor/commit/eb93decc93877c4b92e3ff7e2042f231a1f0eeda2bd0968e83169c12509078db))
* send code of conduct reports to contact@arkwarden.io ([#189](https://github.com/arkwarden-io/arkwarden-refactor/issues/189)) ([4cbe0be](https://github.com/arkwarden-io/arkwarden-refactor/commit/4cbe0be9f74941e2e9e576d9fee3616d8f8d51c26462762d65307ca47394a34e))


### Build & Dependencies

* **deps:** resolve GPT Astra and GPT Sol to GPT-6.3 Astra and GPT-6.2 Sol with @arkwarden/models 0.2.5 ([#185](https://github.com/arkwarden-io/arkwarden-refactor/issues/185)) ([7bd9786](https://github.com/arkwarden-io/arkwarden-refactor/commit/7bd97860f06502f8eecf2f212c24e0b9afd00aaae6c9746086c6be6570a0b4dc))

## [0.2.12](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.11...v0.2.12) (2026-12-19)


### Bug Fixes

* **eval:** create the results directory before writing the accuracy file ([#179](https://github.com/arkwarden-io/arkwarden-refactor/issues/179)) ([c89bb19](https://github.com/arkwarden-io/arkwarden-refactor/commit/c89bb199462dc3d2befe81fc21b99d73c9179b7084edacb5d4867ab58c77b09b))
* **remediate:** give each dispatched concern a group and branch of its own ([#181](https://github.com/arkwarden-io/arkwarden-refactor/issues/181)) ([2e2dd7c](https://github.com/arkwarden-io/arkwarden-refactor/commit/2e2dd7cb1a13a2a0912e7bbab05519e77941fbc4fe46d5aec880ce5f77299948))

## [0.2.11](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.10...v0.2.11) (2026-12-18)


### Features

* **remediate:** mark remediation PRs with the concern ids they fix ([#178](https://github.com/arkwarden-io/arkwarden-refactor/issues/178)) ([5c5e972](https://github.com/arkwarden-io/arkwarden-refactor/commit/5c5e972f2ff35c582e1141a8f7cfbce666757249a8d248d432ae4d53abebbf52))


### Refactoring

* **crosswalk:** take the compliance mapping tables from @arkwarden/crosswalk/mapping ([#176](https://github.com/arkwarden-io/arkwarden-refactor/issues/176)) ([5612151](https://github.com/arkwarden-io/arkwarden-refactor/commit/56121517848784934f91a31a22ab1228b78ba39a75b7a28e7a41e9b587c4efeb))

## [0.2.10](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.9...v0.2.10) (2026-12-17)


### Features

* **sandbox:** add require_sandbox to refuse commands the runner cannot sandbox, on @arkwarden/sandbox 0.3.6 ([#174](https://github.com/arkwarden-io/arkwarden-refactor/issues/174)) ([19ba16e](https://github.com/arkwarden-io/arkwarden-refactor/commit/19ba16e5dc33a4e07401e558760cf93c80d674ed6b06f346e4c896727175be5c))


### Bug Fixes

* **cloud:** stop persisting run learnings the Cloud no longer stores ([#175](https://github.com/arkwarden-io/arkwarden-refactor/issues/175)) ([0c24f41](https://github.com/arkwarden-io/arkwarden-refactor/commit/0c24f415cb085efb72aaa17cb2b366eaf34f32d4c37ce5a485e805305af3d0e5))
* **mcp:** escape resource addresses fully, close HTML comments on --!&gt;, and resolve semver 7.8.6 ([#170](https://github.com/arkwarden-io/arkwarden-refactor/issues/170)) ([4c601e2](https://github.com/arkwarden-io/arkwarden-refactor/commit/4c601e288da0e2c7768a41669e359076b54371f175e135be00207dbb763e05c9))


### Refactoring

* **scan:** import the gate from @arkwarden/scan's public subpaths instead of internal/* ([#171](https://github.com/arkwarden-io/arkwarden-refactor/issues/171)) ([8d339d5](https://github.com/arkwarden-io/arkwarden-refactor/commit/8d339d51baa8a8c18f82e21cacee17c6aa1b068f34b376979dcb1b334f635dc4))


### Build & Dependencies

* **docker:** pull the base image from AWS's mirror of the Docker official images ([#172](https://github.com/arkwarden-io/arkwarden-refactor/issues/172)) ([8546980](https://github.com/arkwarden-io/arkwarden-refactor/commit/8546980c5a776aa290e4fd8ff0ea5f4ff42ea64372770d8c36b75acf55da9656))

## [0.2.9](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.8...v0.2.9) (2026-12-16)


### Bug Fixes

* **assess:** name a version 1 findings baseline instead of dropping it quietly, and take @arkwarden/scan 0.1.6 ([#168](https://github.com/arkwarden-io/arkwarden-refactor/issues/168)) ([4efd2f7](https://github.com/arkwarden-io/arkwarden-refactor/commit/4efd2f714d94495cd814063c32cbeba9d0e60f360927f92a9ee1c4275e431008))
* **deps:** take the sandbox audit fixes from @arkwarden/sandbox 0.3.5 ([#167](https://github.com/arkwarden-io/arkwarden-refactor/issues/167)) ([5af2ed5](https://github.com/arkwarden-io/arkwarden-refactor/commit/5af2ed523c628a21a4ea3328fffc5eee1bfb883b6137ae1c33cadc876fe32ea8))
* **scan:** run the findings gate from @arkwarden/scan 0.1.5 and every sandboxed command through @arkwarden/sandbox ([#166](https://github.com/arkwarden-io/arkwarden-refactor/issues/166)) ([4779c11](https://github.com/arkwarden-io/arkwarden-refactor/commit/4779c110a62763f38ba153b129b278b9336a0ceada3df84ce56159eed91147e6))


### Documentation

* **env:** use Claude Sonnet 5.5 as the example Bedrock model ([#163](https://github.com/arkwarden-io/arkwarden-refactor/issues/163)) ([cbd7957](https://github.com/arkwarden-io/arkwarden-refactor/commit/cbd7957b0e3b50ec74a280bf47042c1f1c566bbfd7a80c1374a074bbdf0a6c6d))
* move the Cloud hand-sync list and mutation-testing notes out of AGENTS.md ([#169](https://github.com/arkwarden-io/arkwarden-refactor/issues/169)) ([eb037c6](https://github.com/arkwarden-io/arkwarden-refactor/commit/eb037c61480d383cd32d73c8118a8d2dc57890ffc531b1a89f495137e313b128))

## [0.2.8](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.7...v0.2.8) (2026-12-15)


### Refactoring

* **terraform:** use the shared plan redaction from @arkwarden/core ([#158](https://github.com/arkwarden-io/arkwarden-refactor/issues/158)) ([f940e65](https://github.com/arkwarden-io/arkwarden-refactor/commit/f940e65f36d8f3ecef17b585269634780eaf6422241d459ebd853b9fd8c50dd6))


### Documentation

* **examples:** pin ArkWarden Scan v0.1.3 in the code-scanning example ([#161](https://github.com/arkwarden-io/arkwarden-refactor/issues/161)) ([74a8e3e](https://github.com/arkwarden-io/arkwarden-refactor/commit/74a8e3ed1e24df3640238d864d027e3be58d9ed1eb4576cac5a49877c2783219))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.334 to 2.1.339 ([#146](https://github.com/arkwarden-io/arkwarden-refactor/issues/146)) ([b53b9b3](https://github.com/arkwarden-io/arkwarden-refactor/commit/b53b9b3703fc62f57374b408755a1e61770ba55a27ecf35ecf279791b438339a))
* **deps-dev:** bump the npm-minor-patch group across 1 directory with 7 updates ([#160](https://github.com/arkwarden-io/arkwarden-refactor/issues/160)) ([a495bc3](https://github.com/arkwarden-io/arkwarden-refactor/commit/a495bc3ec54ec99ed2869eb7a5d358252bc8764b17f21156defd3e67f7ee936e))
* **deps:** bump ubuntu from `d66b366` to `a8417de` ([#143](https://github.com/arkwarden-io/arkwarden-refactor/issues/143)) ([926734a](https://github.com/arkwarden-io/arkwarden-refactor/commit/926734a028cad20dcdfae45873b6be617c2353ea9ac8bfc1b4efc2594dda906a))

## [0.2.7](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.6...v0.2.7) (2026-12-14)


### Features

* **model:** make the free hosted model opt-in on private and Cloud-connected repositories ([#150](https://github.com/arkwarden-io/arkwarden-refactor/issues/150)) ([2a5dd7f](https://github.com/arkwarden-io/arkwarden-refactor/commit/2a5dd7f048be8643de4fe6ed248a85a7d788d8a10c75bd5db940f134f9af6d23))
* **output:** name what a change introduces and count the rest on public repositories ([#142](https://github.com/arkwarden-io/arkwarden-refactor/issues/142)) ([806efe5](https://github.com/arkwarden-io/arkwarden-refactor/commit/806efe50e3ed46281215f4dcc0b1f12914ba17b6f9dc0f1724d31bc243f20f09))


### Bug Fixes

* **azure-devops:** drop a findings gate result for a commit the pull request has moved past ([#152](https://github.com/arkwarden-io/arkwarden-refactor/issues/152)) ([cedfcc8](https://github.com/arkwarden-io/arkwarden-refactor/commit/cedfcc84d9e0e6e3d40a75c788ff238abb2b64a934d99b1fca9ae10aac5c9aa4))
* **cloud:** send the report gzipped and refuse one over the Cloud's size limits ([#151](https://github.com/arkwarden-io/arkwarden-refactor/issues/151)) ([4b3683d](https://github.com/arkwarden-io/arkwarden-refactor/commit/4b3683d544e61b4022d490f6ef5ca34f07b22b4e251d7496af82fc7a3ad31026))
* **gitlab:** keep the CI tokens out of install steps and install checkov by hash in the gate template ([#153](https://github.com/arkwarden-io/arkwarden-refactor/issues/153)) ([5328668](https://github.com/arkwarden-io/arkwarden-refactor/commit/532866885887ac28a4eb5e0c4cb242060aeef908ab59f37e35121807374e1311))
* **plan:** require a bound bundle to post a verdict, widen the cloud-credential guard and tighten host edge cases ([#154](https://github.com/arkwarden-io/arkwarden-refactor/issues/154)) ([f2d71d5](https://github.com/arkwarden-io/arkwarden-refactor/commit/f2d71d5e1fe2b9c1fc28793d4bed6180ca2e8e5b5c4c3134faefae6466e7c886))


### Refactoring

* **scanners:** carve the scanner code away from agent code ([#139](https://github.com/arkwarden-io/arkwarden-refactor/issues/139)) ([3eecbb2](https://github.com/arkwarden-io/arkwarden-refactor/commit/3eecbb2bd2740550cc6c5664b6d58dd5648ca049575e7434ba88cb8af2a76bfe))
* **scanners:** keep type-only imports and scanner tests inside the scan boundary ([#141](https://github.com/arkwarden-io/arkwarden-refactor/issues/141)) ([59a2c37](https://github.com/arkwarden-io/arkwarden-refactor/commit/59a2c377cc06b7857630986b60797bee8367919a468a0b55c7ae6aebde32ee5c))


### Documentation

* add an upgrade note for 0.2 and say where the Azure DevOps and GitLab templates stop ([#155](https://github.com/arkwarden-io/arkwarden-refactor/issues/155)) ([f200fd7](https://github.com/arkwarden-io/arkwarden-refactor/commit/f200fd7f2cafe2e1ee481dccf104172486b127aa92e91c9a2aec5841b9c40bfc))
* **docker:** record that the privileged, passwordless-sudo test container is local only ([#156](https://github.com/arkwarden-io/arkwarden-refactor/issues/156)) ([9a67417](https://github.com/arkwarden-io/arkwarden-refactor/commit/9a674175ef5bac0b3628bc0d0e85810ca00058c7598d07374845dbd3f158c781))
* pin every example and doc to [@v0](https://github.com/v0).2 and refresh the plan-credentials CLI pin ([#148](https://github.com/arkwarden-io/arkwarden-refactor/issues/148)) ([8d08e7d](https://github.com/arkwarden-io/arkwarden-refactor/commit/8d08e7d4ffebd8aed3682dfe0ad9d91b0e5426190a161aeba3877726d6f2342d))
* point the scanning examples and the README at ArkWarden Scan v0.1.0 ([#147](https://github.com/arkwarden-io/arkwarden-refactor/issues/147)) ([6a33f93](https://github.com/arkwarden-io/arkwarden-refactor/commit/6a33f93d8e0d7be27e4bf1e3fa5a9c6caf3329130d20d15fd659604c6da813cc))

## [0.2.6](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.5...v0.2.6) (2026-12-13)


### Bug Fixes

* **policy:** say when a rule could not be checked ([#137](https://github.com/arkwarden-io/arkwarden-refactor/issues/137)) ([7534cf2](https://github.com/arkwarden-io/arkwarden-refactor/commit/7534cf250a91e423340195e4227f9afea74fea70d4f9a76e98adeeaae199766d))

## [0.2.5](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.4...v0.2.5) (2026-12-13)


### Bug Fixes

* **gate:** judge nested scanner config and skip ids against the target branch ([#134](https://github.com/arkwarden-io/arkwarden-refactor/issues/134)) ([33e6527](https://github.com/arkwarden-io/arkwarden-refactor/commit/33e65278b677aa1a72dbce77faf8c70c7f8bf8e02a5e0156ec260866e98430af))
* **models:** pick up @arkwarden/models 0.2.4 for Zen's retired gpt-5-nano ([#135](https://github.com/arkwarden-io/arkwarden-refactor/issues/135)) ([861bed3](https://github.com/arkwarden-io/arkwarden-refactor/commit/861bed38c5b643dec60e319fb7b0c42b429470dd982c8e0219dc9d2ff911acce))

## [0.2.4](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.3...v0.2.4) (2026-12-13)


### Build & Dependencies

* **deps:** move to @arkwarden/core, sandbox, ci and attest 0.3.1 ([#132](https://github.com/arkwarden-io/arkwarden-refactor/issues/132)) ([f3785eb](https://github.com/arkwarden-io/arkwarden-refactor/commit/f3785eb7ed8b4d1a40931e6f659e944e8d49126bc633861a969fb37d43ff3280))

## [0.2.3](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.2...v0.2.3) (2026-12-13)


### Bug Fixes

* **plan-verdict:** label needs-human on GitLab and Azure DevOps, and plan as non-root on GitLab ([#130](https://github.com/arkwarden-io/arkwarden-refactor/issues/130)) ([ccd44d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/ccd44d7ded53f2f42cc388358a83de3c387a07acef74c1ab467a950b0b4ffd42))

## [0.2.2](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.1...v0.2.2) (2026-12-13)


### Bug Fixes

* **gate:** judge the scanners' own suppressions against the target branch ([#128](https://github.com/arkwarden-io/arkwarden-refactor/issues/128)) ([ed9a968](https://github.com/arkwarden-io/arkwarden-refactor/commit/ed9a96889539e56ef3009ee7e3bfb4d74462e58bc858476849fc70bd616c67b2))

## [0.2.1](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.2.0...v0.2.1) (2026-12-12)


### Features

* **github:** map review threads onto the host seam ([#119](https://github.com/arkwarden-io/arkwarden-refactor/issues/119)) ([12ca26f](https://github.com/arkwarden-io/arkwarden-refactor/commit/12ca26f424c64de44f1f6b2ad29e9cdca52c30ed63e02356f28397188179972e))
* **host:** fetch a pull request's head per host and refuse agent runs off GitHub ([#123](https://github.com/arkwarden-io/arkwarden-refactor/issues/123)) ([d32dd96](https://github.com/arkwarden-io/arkwarden-refactor/commit/d32dd965d09aea68a1a6c17bb41ce6e7ca46bb38fa69b1c27bd3d6fe7c62ccce))
* **host:** implement the GitLab merge request writer ([#122](https://github.com/arkwarden-io/arkwarden-refactor/issues/122)) ([5f33634](https://github.com/arkwarden-io/arkwarden-refactor/commit/5f336340e69cdddaa5a8387ea08f37fec14a901b3b636f81af65214a68c25f24))
* **host:** resolve Azure DevOps reviewers by name, email or descriptor ([#120](https://github.com/arkwarden-io/arkwarden-refactor/issues/120)) ([ca2ca67](https://github.com/arkwarden-io/arkwarden-refactor/commit/ca2ca672d644fb574742fa3d6debf4825793b267471ff908c738950adc5b8eb4))
* **plan-verdict:** post through the host seam and wire plan and verdict into the Azure DevOps and GitLab templates ([#124](https://github.com/arkwarden-io/arkwarden-refactor/issues/124)) ([fb77e55](https://github.com/arkwarden-io/arkwarden-refactor/commit/fb77e557c8b6d248b1274bfb7d0073548818dd7bce4b237547809c5a04db6321))


### Bug Fixes

* **assess:** make the Azure DevOps and GitLab gates conclusive ([#118](https://github.com/arkwarden-io/arkwarden-refactor/issues/118)) ([d0996fe](https://github.com/arkwarden-io/arkwarden-refactor/commit/d0996fe1c5c3515442325d88dacc661cc457bb128b0c585bb2ff2d81c8630956))
* **azure-devops:** treat Azure Pipelines as CI and record the live gate run ([#115](https://github.com/arkwarden-io/arkwarden-refactor/issues/115)) ([ea52a73](https://github.com/arkwarden-io/arkwarden-refactor/commit/ea52a7319b705a6f2af753faedfe6c18b80068ec4926beae481e77333a510930))
* **gitlab:** run the findings gate as a non-root user and record the live run ([#126](https://github.com/arkwarden-io/arkwarden-refactor/issues/126)) ([df25041](https://github.com/arkwarden-io/arkwarden-refactor/commit/df25041918d7f5c3aedf5343673d156ddfb1e739c2b1e373e8f02c963ced1c61))
* **gitlab:** treat GitLab CI as CI and refuse its variables in unsafe_overrides ([#121](https://github.com/arkwarden-io/arkwarden-refactor/issues/121)) ([d09bf07](https://github.com/arkwarden-io/arkwarden-refactor/commit/d09bf0780d5f4abc81ad599139a17bf035ae4305da39997db5cf971d0d941499))
* **scripts:** accept SHA-256 commit ids when moving the Cloud's Action pin ([#117](https://github.com/arkwarden-io/arkwarden-refactor/issues/117)) ([dff4375](https://github.com/arkwarden-io/arkwarden-refactor/commit/dff4375f71439f0a5e364cae3be0740afd5b292abc26def8daeab90a2484b6e4))


### Documentation

* **azure-devops:** record the two-account findings-gate checks ([#127](https://github.com/arkwarden-io/arkwarden-refactor/issues/127)) ([f22802b](https://github.com/arkwarden-io/arkwarden-refactor/commit/f22802bccc2b6deaf67fbe74321747ce8ce649605e3bfbbbbd2d464079c7043a))
* **host:** say what is ready for the agent modes on Azure DevOps and GitLab ([#125](https://github.com/arkwarden-io/arkwarden-refactor/issues/125)) ([7371d87](https://github.com/arkwarden-io/arkwarden-refactor/commit/7371d87c3c3376d7c2a44ffc77c562c7c4eaff0237cf3690d71483e8d9eeb7c7))
* name the provider of the free fallback model and how to keep code off it ([#116](https://github.com/arkwarden-io/arkwarden-refactor/issues/116)) ([3b9a8a7](https://github.com/arkwarden-io/arkwarden-refactor/commit/3b9a8a7146aba7614f58c8362cc78c2fb80fdb2eb1309009a33434a27372e57f))
* **security:** add the emergency-release flow and say exactly which credentials the Cloud stores ([#113](https://github.com/arkwarden-io/arkwarden-refactor/issues/113)) ([b033f0a](https://github.com/arkwarden-io/arkwarden-refactor/commit/b033f0a7f0a7b13d97d97a6e0e7624a8a2e8089d0feac7eea677d87a3943fe22))

## [0.2.0](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.6...v0.2.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* hold APPROVE on a failed scan, harden docker secrets, binary paths and Terraform reads ([#110](https://github.com/arkwarden-io/arkwarden-refactor/issues/110))
* **deps:** move to @arkwarden/* 0.3.0 and read through the verified real path ([#109](https://github.com/arkwarden-io/arkwarden-refactor/issues/109))

### Features

* **host:** add a read-only GitLab findings gate with akw assess --report-to gitlab ([#92](https://github.com/arkwarden-io/arkwarden-refactor/issues/92)) ([f3e1dc3](https://github.com/arkwarden-io/arkwarden-refactor/commit/f3e1dc3055fd5829696e7a2918d288514e32e2caaf71b05e189b8bd0825bcf78))
* plan in an approved credentials job and keep cloud credentials out of the agent job ([#101](https://github.com/arkwarden-io/arkwarden-refactor/issues/101)) ([c3f152b](https://github.com/arkwarden-io/arkwarden-refactor/commit/c3f152b1566ae33488b0ee4c079e1477f3241528fe86090a8f7fff832517f323))
* **plan-preflight:** refuse state backend and remote state changes, and run infracost sealed off from the agent ([#104](https://github.com/arkwarden-io/arkwarden-refactor/issues/104)) ([6eac851](https://github.com/arkwarden-io/arkwarden-refactor/commit/6eac851549ea60cb556cb758a502d75c4d7caea7ab081e4678947d5f56da8e7e))


### Bug Fixes

* **agents:** keep engine files and checkout config out of the agent's reach, withhold GitHub from the shell, and tighten the destroy gate ([#100](https://github.com/arkwarden-io/arkwarden-refactor/issues/100)) ([52e406c](https://github.com/arkwarden-io/arkwarden-refactor/commit/52e406c424d606727b04f42b8e79de8b5bcd089177ca3aec765ffad3ca823b31))
* **deps:** move to @arkwarden/* 0.3.0 and read through the verified real path ([#109](https://github.com/arkwarden-io/arkwarden-refactor/issues/109)) ([957218c](https://github.com/arkwarden-io/arkwarden-refactor/commit/957218cf8ba735c138669c7ff108dd591356d52b31d202ebc4edce7ade969a46))
* fail review, config and destroy gates closed, and stop tool output writing workflow commands ([#95](https://github.com/arkwarden-io/arkwarden-refactor/issues/95)) ([a96c570](https://github.com/arkwarden-io/arkwarden-refactor/commit/a96c570ce54ea63ad816f8220aa823018a36c0120876e86d68b1c4e5c9723047))
* **gitlab:** defuse a label after any run of tildes in note text, strikethrough included ([#102](https://github.com/arkwarden-io/arkwarden-refactor/issues/102)) ([fcf4d27](https://github.com/arkwarden-io/arkwarden-refactor/commit/fcf4d27c529a252886115886e1ef4c1c66db1424c18b0f39ba25429408d3ad5a))
* hold APPROVE on a failed scan, harden docker secrets, binary paths and Terraform reads ([#110](https://github.com/arkwarden-io/arkwarden-refactor/issues/110)) ([a9589e4](https://github.com/arkwarden-io/arkwarden-refactor/commit/a9589e4f8779b5ab6a372ca87691732e498e47ea50f358a4e604ef797a02100f))
* keep unguarded modes off unattended runs, keep subagent git read-only and seal the askpass scripts ([#106](https://github.com/arkwarden-io/arkwarden-refactor/issues/106)) ([f1bdc31](https://github.com/arkwarden-io/arkwarden-refactor/commit/f1bdc3183fb337914e15cda37b7fefeba8ceaa81e8f606900436b08f503c7815))
* report failed runs as failed, stop retries resending a turn, and pin Terraform and TFLint by hash ([#99](https://github.com/arkwarden-io/arkwarden-refactor/issues/99)) ([088011a](https://github.com/arkwarden-io/arkwarden-refactor/commit/088011a623a183b202869de2708eaded72c06251d56fc0edae4bf7ee47b7cb1b))
* **review:** hold approvals to the scanner gate and keep comments, labels and dashboard writes inside the run's scope ([#98](https://github.com/arkwarden-io/arkwarden-refactor/issues/98)) ([ff220d0](https://github.com/arkwarden-io/arkwarden-refactor/commit/ff220d0abfe0cb063801e431902f99802afebdb43f75b7c9cdb1479b025c4bb5))
* **run:** finish inside the job's time limit, wait out Claude rate limits and drop the OpenCode plugin seed ([#103](https://github.com/arkwarden-io/arkwarden-refactor/issues/103)) ([82db850](https://github.com/arkwarden-io/arkwarden-refactor/commit/82db850bbeb0473e33765f164f2eafde1b61c280ee348a48a202850b3063842f))
* **security:** close write paths after outsider or third-party text and trust only the target branch on Azure DevOps and GitLab ([#96](https://github.com/arkwarden-io/arkwarden-refactor/issues/96)) ([d099fd8](https://github.com/arkwarden-io/arkwarden-refactor/commit/d099fd813eaa0b9003754f29798888648d548d7d58d902cc621c70fa46eb6e6e))


### Documentation

* **azure-devops:** flag the adapter as not yet run live and its write methods as unsupported ([#111](https://github.com/arkwarden-io/arkwarden-refactor/issues/111)) ([281a4fb](https://github.com/arkwarden-io/arkwarden-refactor/commit/281a4fb92c76eed172b0f8639fe61773c17f77ff02186b8c3dc4763e3b6be2ed))


### Build & Dependencies

* **docker:** install checkov with a digest-pinned uv instead of pip ([#105](https://github.com/arkwarden-io/arkwarden-refactor/issues/105)) ([accc7d8](https://github.com/arkwarden-io/arkwarden-refactor/commit/accc7d860194af7e56f3070a374f13d44ff0371779ddbbaaf353597e2e71861b))

## [0.1.6](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.5...v0.1.6) (2026-12-10)


### Features

* **cloud:** report the AI model a run used in run.model ([#90](https://github.com/arkwarden-io/arkwarden-refactor/issues/90)) ([0e9382c](https://github.com/arkwarden-io/arkwarden-refactor/commit/0e9382cde0f032fbf6912540b5a2282330fe079400a3af8a21cc0858d200e63e))
* **host:** route pull request writes through a host writer, with an Azure DevOps adapter ([#88](https://github.com/arkwarden-io/arkwarden-refactor/issues/88)) ([9f1ad54](https://github.com/arkwarden-io/arkwarden-refactor/commit/9f1ad5463b961e212a71a364b7ba4927327ca207fa6d6146de9c76ca14a9ac00))


### Bug Fixes

* **ci:** credit shell reads of the PR diff toward review coverage ([#91](https://github.com/arkwarden-io/arkwarden-refactor/issues/91)) ([e160168](https://github.com/arkwarden-io/arkwarden-refactor/commit/e16016810755578aa9717e7d5c68292430f863a899a83648b5d3d584e856c81e))

## [0.1.5](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.4...v0.1.5) (2026-12-09)


### Features

* end the run ahead of the job's time limit and fetch shallow PR checkouts to the depth they need ([#87](https://github.com/arkwarden-io/arkwarden-refactor/issues/87)) ([ed96f66](https://github.com/arkwarden-io/arkwarden-refactor/commit/ed96f666f6afb6152668df38c60a30b3c7ce368c31280ad923c5d245b0072f60))
* **refactor:** open a tidy pull request stacked on an ArkWarden Import branch when the workflow is handed one ([#72](https://github.com/arkwarden-io/arkwarden-refactor/issues/72)) ([5e02f77](https://github.com/arkwarden-io/arkwarden-refactor/commit/5e02f77a5c78fed15c1c031e13722e1effaa6b82ea295182f805b97dfe9be0c0))
* **terraform:** flag provider ranges, thin lock files and auto-updates ([#82](https://github.com/arkwarden-io/arkwarden-refactor/issues/82)) ([f801999](https://github.com/arkwarden-io/arkwarden-refactor/commit/f801999a6e952af2e1e3e1873b6186560e476cdf0b4e76cc9339343937e2056b))


### Bug Fixes

* **deps:** hold HashiCorp releases from 5 December and wait 7 days ([#81](https://github.com/arkwarden-io/arkwarden-refactor/issues/81)) ([d7d81ef](https://github.com/arkwarden-io/arkwarden-refactor/commit/d7d81efae6feffcb35f83ce017d982605bf7e9640022b093fbcb558bd9288611))
* **guardrails:** make the sandbox, input, path, apply and label gates fail closed ([#80](https://github.com/arkwarden-io/arkwarden-refactor/issues/80)) ([f49a196](https://github.com/arkwarden-io/arkwarden-refactor/commit/f49a196a532e18e34cd29a5cc91c96826fcc44e3912c45889c485b5e3257516d))
* **mcp:** keep the engine's tools loaded and their schemas accepted by strict providers ([#83](https://github.com/arkwarden-io/arkwarden-refactor/issues/83)) ([e4b2d03](https://github.com/arkwarden-io/arkwarden-refactor/commit/e4b2d03ac55c905fb1f3ec745d8cea80373b18ef248282fe392fe725b37e712d))
* **review:** count a landed review, name unclassified provider failures and harden the comment-fix example ([#84](https://github.com/arkwarden-io/arkwarden-refactor/issues/84)) ([795e8f8](https://github.com/arkwarden-io/arkwarden-refactor/commit/795e8f8aa4f9c1c4a2ec8e5703d37d70999dc1c43d72d2f7fcee61777c549d31))
* **security:** bind equivalence proofs and re-scans to the shipped tree and tighten outward-write guards ([#74](https://github.com/arkwarden-io/arkwarden-refactor/issues/74)) ([31ae73b](https://github.com/arkwarden-io/arkwarden-refactor/commit/31ae73bd83cdf3669a560c36521e240342e6bf43f3118465f42d955c91181f07))
* **security:** run no checkout-named program in the engine's git, and read commit statuses ([#86](https://github.com/arkwarden-io/arkwarden-refactor/issues/86)) ([8df051e](https://github.com/arkwarden-io/arkwarden-refactor/commit/8df051ed26b1076cf7ef26633e4ce015212a3984250d498a644c803dc0418f12))


### Documentation

* add a trade marks section to the README ([#71](https://github.com/arkwarden-io/arkwarden-refactor/issues/71)) ([df8e9a6](https://github.com/arkwarden-io/arkwarden-refactor/commit/df8e9a6394e2299a2d9e2130f1a2dedd2c895562b0a3543ae7e541de9e62d1c1))
* make the Refactor first run accurate and add troubleshooting and FAQ ([#73](https://github.com/arkwarden-io/arkwarden-refactor/issues/73)) ([4d7d2e2](https://github.com/arkwarden-io/arkwarden-refactor/commit/4d7d2e2f303ef0ef4dce1df413f052158051e8124ef96ee4a226a1aaecc2e956))
* show each action input's real default and a current model in the generated docs ([#75](https://github.com/arkwarden-io/arkwarden-refactor/issues/75)) ([568e3df](https://github.com/arkwarden-io/arkwarden-refactor/commit/568e3df590aa229d9fd414e811af516c2bdaedba7abab23c4ed1f7d96928f863))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.332 to 2.1.334 ([#79](https://github.com/arkwarden-io/arkwarden-refactor/issues/79)) ([1f9112b](https://github.com/arkwarden-io/arkwarden-refactor/commit/1f9112bca42c26915339e15ff11b1346e3c15f94babd1708240d7a4ee514fe28))
* **deps-dev:** bump fast-check from 4.10.3 to 4.11.0 in the npm-minor-patch group ([#67](https://github.com/arkwarden-io/arkwarden-refactor/issues/67)) ([d6b519d](https://github.com/arkwarden-io/arkwarden-refactor/commit/d6b519d632997171b0c76ee181674ff249c1905794a84ae798dee751316581c2))
* **deps-dev:** bump jose from 6.2.18 to 6.2.19 in the npm-minor-patch group ([#78](https://github.com/arkwarden-io/arkwarden-refactor/issues/78)) ([77cf2d3](https://github.com/arkwarden-io/arkwarden-refactor/commit/77cf2d3a3f6870e319ca2dd162223e07ab9dc4f8bf2d1d52c65e321be9278306))
* **deps:** keep @types/node on the Node major the code runs on ([#70](https://github.com/arkwarden-io/arkwarden-refactor/issues/70)) ([7474f86](https://github.com/arkwarden-io/arkwarden-refactor/commit/7474f863f9a9d71d0799b5e7c868a63a4518aed708bfab6c1943bcbc9f379263))
* **deps:** take @arkwarden/nomenclature 0.1.5 ([#65](https://github.com/arkwarden-io/arkwarden-refactor/issues/65)) ([5f68f5f](https://github.com/arkwarden-io/arkwarden-refactor/commit/5f68f5fe9c045087b463f772a87504aa8b1ff59d4b522e1a97f59de76a544b93))
* **deps:** take @arkwarden/nomenclature 0.1.6 ([#76](https://github.com/arkwarden-io/arkwarden-refactor/issues/76)) ([70bca5b](https://github.com/arkwarden-io/arkwarden-refactor/commit/70bca5bc814314102eba30c887853f140ea6ec58b14ae6e38bf497175fe54d39))

## [0.1.4](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.3...v0.1.4) (2026-12-07)


### Features

* **agent:** run Claude Code against Anthropic with workload identity federation instead of a stored API key ([#62](https://github.com/arkwarden-io/arkwarden-refactor/issues/62)) ([7dc48b1](https://github.com/arkwarden-io/arkwarden-refactor/commit/7dc48b1b915f7dd03a2805c054069f35a0a5fc9f81f3abef76c062e74f14b6c8))
* **assess:** report the findings gate to Azure Pipelines and Azure Repos pull requests ([#60](https://github.com/arkwarden-io/arkwarden-refactor/issues/60)) ([5098a3d](https://github.com/arkwarden-io/arkwarden-refactor/commit/5098a3d9d006584cb6369657dcf82a3b46cf9e798da2df75bec2f10e88cac758))
* **host:** add a Git-host seam with an Azure DevOps adapter for CI context, logging and pull request comments, threads and status ([#50](https://github.com/arkwarden-io/arkwarden-refactor/issues/50)) ([05e32ba](https://github.com/arkwarden-io/arkwarden-refactor/commit/05e32ba6692c50b81a0cef8a4b6ed045550301d6f325d414e6a81f6a691097b3))
* **mcp:** check an AWS Name tag against the team naming pattern ([#57](https://github.com/arkwarden-io/arkwarden-refactor/issues/57)) ([37cf3cc](https://github.com/arkwarden-io/arkwarden-refactor/commit/37cf3cc333c2dd2f285dc58adc38fd15eeaceb56ed800d196e962c77f8f739fe))
* **mcp:** check the cloud names of aws resources against the rules AWS's API models state ([#56](https://github.com/arkwarden-io/arkwarden-refactor/issues/56)) ([0d9fd2d](https://github.com/arkwarden-io/arkwarden-refactor/commit/0d9fd2d15cf981bb2649ec2ef632bb36e4fc7d89d4d1de17d4fdbdf46bd3641d))
* **mcp:** judge the cloud names a variable builds from a supplied plan JSON ([#61](https://github.com/arkwarden-io/arkwarden-refactor/issues/61)) ([6ec4fee](https://github.com/arkwarden-io/arkwarden-refactor/commit/6ec4fee1f25c93649c1752afc0830ebec48d2d7a9b3914e61c538ef4d2844038))
* **naming:** check Google Cloud resource names and add the google-blueprint preset ([#45](https://github.com/arkwarden-io/arkwarden-refactor/issues/45)) ([0a08cbe](https://github.com/arkwarden-io/arkwarden-refactor/commit/0a08cbeb21b3977421e4a3c471e5455e2be330e1b30215871f3e2161839f0ace))


### Bug Fixes

* neutralise Azure Pipelines logging commands in assess output, refuse ambiguous-session pushes, correct shell allow-list docs ([#63](https://github.com/arkwarden-io/arkwarden-refactor/issues/63)) ([12bd6b5](https://github.com/arkwarden-io/arkwarden-refactor/commit/12bd6b5a56990ec0b6c0c4fd6936fa703effa1b448ed08d2cd51a73ff4f9fe62))

## [0.1.3](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.2...v0.1.3) (2026-12-06)


### Documentation

* drop the references to a private workspace document from AGENTS.md ([#51](https://github.com/arkwarden-io/arkwarden-refactor/issues/51)) ([a6e38e5](https://github.com/arkwarden-io/arkwarden-refactor/commit/a6e38e500a6c3eda98721b3cabe2263f1a42f84aae03ca0b1c620e84f5a5f4f6))

## [0.1.2](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.1...v0.1.2) (2026-12-06)


### Features

* **models:** point examples and live-run helpers at the Claude 5.5 models ([#53](https://github.com/arkwarden-io/arkwarden-refactor/issues/53)) ([8d6c756](https://github.com/arkwarden-io/arkwarden-refactor/commit/8d6c7565f63e46c11cacf6e277245a5c5ab5f1639c237542ac4b5a3acbd480b1))


### Bug Fixes

* **billing:** show the Cloud's own message and the real billing page when it declines a managed-model run ([#52](https://github.com/arkwarden-io/arkwarden-refactor/issues/52)) ([92d6ce0](https://github.com/arkwarden-io/arkwarden-refactor/commit/92d6ce028df55447fc711f6f0d3ce4ad564806c75b19c3fd2250f2b4bc9345c1))
* **mcp:** follow the issues a bot-authored pull request refers to and stop trusting a claimed bot commit identity ([#48](https://github.com/arkwarden-io/arkwarden-refactor/issues/48)) ([c6a743b](https://github.com/arkwarden-io/arkwarden-refactor/commit/c6a743bf12766a5393281e75266d87d3f2235b19b7fb4bde7dbb083d72022ef7))


### Build & Dependencies

* **deps:** bump knip to 6.51.1 and drop the exports it now reports as unused ([#47](https://github.com/arkwarden-io/arkwarden-refactor/issues/47)) ([d25ae93](https://github.com/arkwarden-io/arkwarden-refactor/commit/d25ae937ce68a34da0b37dee51c093065235bcba4dbb9cf1e73cb3c58dd8dd54))

## [0.1.1](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.0...v0.1.1) (2026-12-05)


### Features

* **brand:** write the product name as ArkWarden in all text ([#25](https://github.com/arkwarden-io/arkwarden-refactor/issues/25)) ([f620684](https://github.com/arkwarden-io/arkwarden-refactor/commit/f620684f4d54a10a6159fa209816d01c2725d50d21e6cd12e517021cb8453dd0))
* **cli:** rename the command to arkwarden-refactor ([#40](https://github.com/arkwarden-io/arkwarden-refactor/issues/40)) ([2dd7bf7](https://github.com/arkwarden-io/arkwarden-refactor/commit/2dd7bf75dad9b45c1ebf2bf6b22a1c8f5734faac094ab746330eeb1474c1884f))
* **drift:** point drifted arkwarden-import roots to the Action that fixes them behind a zero-change plan ([#22](https://github.com/arkwarden-io/arkwarden-refactor/issues/22)) ([a28f854](https://github.com/arkwarden-io/arkwarden-refactor/commit/a28f854baaa6950185d25d5bead21bf917943e02afb162ec6245c7d75df9d757))
* **mcp:** ask the person to confirm a remediation push, bound to a digest of the change ([#34](https://github.com/arkwarden-io/arkwarden-refactor/issues/34)) ([84db151](https://github.com/arkwarden-io/arkwarden-refactor/commit/84db1517eabf48093b513960e23734bc689cc48623cf1ca7cecd21d4f0757841))
* **rules:** report Azure resource names that Azure refuses or that break the repository's naming convention ([#39](https://github.com/arkwarden-io/arkwarden-refactor/issues/39)) ([6bcb46b](https://github.com/arkwarden-io/arkwarden-refactor/commit/6bcb46bd37b47ff3a2bc88da29255b6253a9366f27b9e313837ff141f42c8efb))
* **terraform:** report resource, data and module labels that are not snake_case, behind an identifier_style opt-in ([#33](https://github.com/arkwarden-io/arkwarden-refactor/issues/33)) ([4749e01](https://github.com/arkwarden-io/arkwarden-refactor/commit/4749e0153b03642b2ed673bab149c029345706391262a890609b7f2562869e3f))


### Bug Fixes

* **cloud:** never send the workflow's GitHub token to Cloud and report a missing org policy as not applied ([#9](https://github.com/arkwarden-io/arkwarden-refactor/issues/9)) ([a8f7b5e](https://github.com/arkwarden-io/arkwarden-refactor/commit/a8f7b5e97935c2ea53a557233966d68b49ec5eac10c4c1709b001e0460347b1a))
* **deps:** resolve glob 14.0.7 and minimatch 11.0.10 to close Dependabot alerts ([#37](https://github.com/arkwarden-io/arkwarden-refactor/issues/37)) ([0309508](https://github.com/arkwarden-io/arkwarden-refactor/commit/03095082e967feaf7fc80f86c86213d58835617e0635ea4a760aba05dc3ac439))
* **examples:** pin the drift-detect plan redactor to the published release ([#24](https://github.com/arkwarden-io/arkwarden-refactor/issues/24)) ([34a5f0c](https://github.com/arkwarden-io/arkwarden-refactor/commit/34a5f0ccd7ca739c9b31cfe7ffece3a014fc24bfa465422d29631b3f50aef6b0))
* **gate:** report the findings gate inconclusive when its settings were not read from a reviewed base, and mask heredoc and shell-style secrets in egress snippets ([#29](https://github.com/arkwarden-io/arkwarden-refactor/issues/29)) ([88436cb](https://github.com/arkwarden-io/arkwarden-refactor/commit/88436cb684075e901c6eefd8533788e095a469db8f7f1a08c62a382a5fad57cf))
* **gates:** fail closed when the org policy or the base ref is unreadable, and read plan roots and moved targets from the repository root ([#18](https://github.com/arkwarden-io/arkwarden-refactor/issues/18)) ([dad2d17](https://github.com/arkwarden-io/arkwarden-refactor/commit/dad2d1764dda2d9a6b44c417761915b4ae4bbcfa111c8f037ac4951657ff0aa3))
* **git:** confine pushes to the engine's namespace, refuse fork-commit fetches, and verify commenter write permission ([#14](https://github.com/arkwarden-io/arkwarden-refactor/issues/14)) ([edb9b2f](https://github.com/arkwarden-io/arkwarden-refactor/commit/edb9b2fda889c2e469f50b7b9a955738c3b975975dcfdbadc5300e12c73bd7b9))
* **git:** create the oversized git output file exclusively so a planted link is never written through ([#20](https://github.com/arkwarden-io/arkwarden-refactor/issues/20)) ([d7414a1](https://github.com/arkwarden-io/arkwarden-refactor/commit/d7414a1b8df88daf72d16a90d0ec4de27742336bf3ffba01026489cb021f3c9f))
* **git:** refuse push_tags and delete_branch after outsider text and outside the engine's namespace ([#16](https://github.com/arkwarden-io/arkwarden-refactor/issues/16)) ([250b0b9](https://github.com/arkwarden-io/arkwarden-refactor/commit/250b0b91a4b30372a381e107fd73fb8299c5b207eb3c9848ac75497922732e70))
* **guardrails:** excuse a stateful removal only by an exact resolving moved block, cover only planned roots, and treat a missing untrusted policy as inconclusive ([#15](https://github.com/arkwarden-io/arkwarden-refactor/issues/15)) ([555d4c6](https://github.com/arkwarden-io/arkwarden-refactor/commit/555d4c630cb51258ce3433015a2b9a18df91181d7d1f49bf17c0cf0681c0c3d1))
* **guardrails:** take gate config from the PR base, bind the destroy gate to the pushed tree, and run plan only on trusted trees ([#13](https://github.com/arkwarden-io/arkwarden-refactor/issues/13)) ([9ff7e85](https://github.com/arkwarden-io/arkwarden-refactor/commit/9ff7e85587e255c689c10d174eacf764f576c910b9b6398c1b44636b19a78d6e))
* **mcp:** judge an engine bot's comment by its thread and bind a run to its event's pull request up front ([#43](https://github.com/arkwarden-io/arkwarden-refactor/issues/43)) ([b6b0b1e](https://github.com/arkwarden-io/arkwarden-refactor/commit/b6b0b1e2f6b664fe5d6892abf37683230a8d3c75f51acae9db8ee37a3c5948a2))
* **mcp:** mark the run as holding outsider text on every entry and bind review tools to its pull request ([#31](https://github.com/arkwarden-io/arkwarden-refactor/issues/31)) ([73f2585](https://github.com/arkwarden-io/arkwarden-refactor/commit/73f25859261070b2d8b378501aa523a94cb0dc57f14df9fce7db5b8fee15e2ba))
* **mcp:** quote outsider GitHub text as data and only edit comments the run wrote ([#11](https://github.com/arkwarden-io/arkwarden-refactor/issues/11)) ([529d3cd](https://github.com/arkwarden-io/arkwarden-refactor/commit/529d3cd61b73ae0f6077750ebd7c08cecc7aa6e078099daff16c899b9cbc9f94))
* **mcp:** refuse every GitHub-writing tool once the run has read outsider text ([#23](https://github.com/arkwarden-io/arkwarden-refactor/issues/23)) ([1f681ac](https://github.com/arkwarden-io/arkwarden-refactor/commit/1f681ac0acda41ceee2222ab4617c8f2b8e8b9b4321f726ce73e64a9317a7c7a))
* **mcp:** treat unsigned commit authors, cross-reference titles and fork PR titles as outsider text, and mask credentials in egress snippets ([#17](https://github.com/arkwarden-io/arkwarden-refactor/issues/17)) ([94b3904](https://github.com/arkwarden-io/arkwarden-refactor/commit/94b3904aba04c32452ab02138371f927523cc618cc87b9c878e5244d4bc381e0))
* **mcp:** write module docs, SARIF, cost and learnings files without following planted links ([#30](https://github.com/arkwarden-io/arkwarden-refactor/issues/30)) ([43910f3](https://github.com/arkwarden-io/arkwarden-refactor/commit/43910f366f47670f496e0a3b6e016b840a08816985ff303dcf648f85b04a3564))
* **naming:** bound the naming-convention match so a crafted resource name cannot stall a review ([#46](https://github.com/arkwarden-io/arkwarden-refactor/issues/46)) ([e106ca6](https://github.com/arkwarden-io/arkwarden-refactor/commit/e106ca6c62bdee89699ea8c4b004301bc4b16839c605658d0afba1ffc7ff7e63))
* **release:** bind dispatch recovery to a released tag on main and drop unsafe start-up overrides ([#10](https://github.com/arkwarden-io/arkwarden-refactor/issues/10)) ([eec57d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/eec57d72ab8dcdacfee0cad83b3c05f45d9122135b27e87f07153d4fb0f04d71))
* **sandbox:** accept a workspace root reached through a symlink when creating directories inside it ([#42](https://github.com/arkwarden-io/arkwarden-refactor/issues/42)) ([5d5ad56](https://github.com/arkwarden-io/arkwarden-refactor/commit/5d5ad5685f38cf8759ff3dc671665925f38fd730f252e5d206562af572227c7b))
* **sandbox:** bind the egress socket only onto the file the run made, and refuse a socket path swapped before the mount ([#28](https://github.com/arkwarden-io/arkwarden-refactor/issues/28)) ([9b0320c](https://github.com/arkwarden-io/arkwarden-refactor/commit/9b0320c06252b297e0bb87016d6b9b0b4c9343a47260eb451c1324f95ff8ff8a))
* **sandbox:** create tool output files exclusively, fail the pretool gate closed and record the evidence severity scope ([#19](https://github.com/arkwarden-io/arkwarden-refactor/issues/19)) ([835cf9f](https://github.com/arkwarden-io/arkwarden-refactor/commit/835cf9f7c5d589971c9488b0080f78569638f5bbf38298421a5613728868f7f4))
* **sandbox:** hide workspace credential files from the shell and drop the variables that point at them ([#35](https://github.com/arkwarden-io/arkwarden-refactor/issues/35)) ([8dea331](https://github.com/arkwarden-io/arkwarden-refactor/commit/8dea331147f83509d6e68030f95ea8f0b62e6090c31473b8a7fd81fd97636a4c))
* **sandbox:** refuse emitted artefact writes through a parent directory linked out of the workspace ([#21](https://github.com/arkwarden-io/arkwarden-refactor/issues/21)) ([467d374](https://github.com/arkwarden-io/arkwarden-refactor/commit/467d37498d8e988f26dee4cc7a3f1a44247322cd9e54be4a66cc7e8d9395b553))
* **sandbox:** seal git dirs, runner credentials and harness scripts, and drop the GitHub API and npm registry from the shell's default egress ([#12](https://github.com/arkwarden-io/arkwarden-refactor/issues/12)) ([6011ebf](https://github.com/arkwarden-io/arkwarden-refactor/commit/6011ebfd0bc652c9255a7d245d2e735c432616ba6981715cca7b6685b63ed72f))


### Build & Dependencies

* bump pinned Terraform to 1.17.3 and tflint to v0.66.0 ([#36](https://github.com/arkwarden-io/arkwarden-refactor/issues/36)) ([dc94056](https://github.com/arkwarden-io/arkwarden-refactor/commit/dc9405601cf4a4122d80dc6cafa14e6621b4c8da1cf1c89ac2b618fabd4a95c5))
* **deps:** refresh dev dependencies, Trivy and the pinned actions ([#38](https://github.com/arkwarden-io/arkwarden-refactor/issues/38)) ([368e781](https://github.com/arkwarden-io/arkwarden-refactor/commit/368e78191dc4c7ca85894704abc8b28a6f050d0dd352748c3844531e420f0c93))
* ship third-party licence notices with the bundle ([#7](https://github.com/arkwarden-io/arkwarden-refactor/issues/7)) ([64af3df](https://github.com/arkwarden-io/arkwarden-refactor/commit/64af3df8faab2be2843453d1a06640fd9f8089bb0d1d6ad1fa6e957a18767b7b))

## [0.1.0](https://github.com/arkwarden-io/arkwarden-refactor/compare/v0.1.0...v0.1.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* rename Infraweaver to ArkWarden Refactor across code, config and wire identifiers ([#210](https://github.com/arkwarden-io/arkwarden-refactor/issues/210))
* **terraform:** run engine Terraform in the shell sandbox ([#157](https://github.com/arkwarden-io/arkwarden-refactor/issues/157))
* the disabled stop hook and its settings are removed.

### Features

* **action:** :sparkles: add concern_ids input for targeted remediation ([1690279](https://github.com/arkwarden-io/arkwarden-refactor/commit/1690279eb2ca3f070462232a5bb200f79a3357baf6242178c724ad7f7ac4826f))
* add AWS IAM Policy module with complete implementation ([9691e68](https://github.com/arkwarden-io/arkwarden-refactor/commit/9691e68b847b3f32e5f454cd20dc163ac4f6d06d8ad02340b357e488be0ef919))
* add component field to release-please configuration ([4737400](https://github.com/arkwarden-io/arkwarden-refactor/commit/473740012430f9aa106e2167662531915b61c988e83d7c76a6b91f1ac8933a6e))
* Add fixtures for unused house modules and competing candidates ([a98f7d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/a98f7d753e73e1140f179d4d6525d53c6adcab360071a7b91ea911d10b172e2e))
* add GitNexus code intelligence guidelines and update .gitignore for .claude directory ([c59748b](https://github.com/arkwarden-io/arkwarden-refactor/commit/c59748b5894f94015bec7d36f539febdc621d087f7618d18bfc322eadc17b966))
* add release workflow for automated versioning and publishing to npm ([41245c4](https://github.com/arkwarden-io/arkwarden-refactor/commit/41245c49168821d276fbbf07d1ca6de2b4d1bd8659f80a5562a498f350a0875b))
* add static runner for fixture contracts and tfautomv cross-check ([2d915a7](https://github.com/arkwarden-io/arkwarden-refactor/commit/2d915a796001307acb9b31b7c4d320736cd55b251a705ea2090a7d165b48bc90))
* add vendored corpus integrity tests and update state files for resource movements ([ea7af66](https://github.com/arkwarden-io/arkwarden-refactor/commit/ea7af668dfd1839571b41c72de0cf39b7f5511885393deb0331f9cbb444d2c49))
* added azure and gcp test cases + fixes ([dd5da57](https://github.com/arkwarden-io/arkwarden-refactor/commit/dd5da577bd263d0b5dfc4631aa79c7a75a5c2ccf9a5a7a9bbdde3cc66ad87400))
* added unit tests for review cleanup, run handling, and lifecycle management ([d0dad35](https://github.com/arkwarden-io/arkwarden-refactor/commit/d0dad35dd2e793d8cd5070cdd4b3d7264b05fdff822427106e5b27260b47d723))
* **agent:** :sparkles: add resolveModelWithGating ([1bf68a2](https://github.com/arkwarden-io/arkwarden-refactor/commit/1bf68a28bcb8b53e6310e4029490f3900f6b8274016042f53824b69948d0c413))
* **agents:** cap model calls with max_llm_calls and run both harnesses on one hook lifecycle ([#150](https://github.com/arkwarden-io/arkwarden-refactor/issues/150)) ([1a14e7d](https://github.com/arkwarden-io/arkwarden-refactor/commit/1a14e7ddf34fb2ebc4955842ad11a9524c81ecbb975a4c30d14e4b72e7ab9bc6))
* **assessment:** :sparkles: add read-only Terraform assessment tool ([42f4b65](https://github.com/arkwarden-io/arkwarden-refactor/commit/42f4b6511cbe64db858e331db9a64e0b2a76f83a53292c28f56ce63ab616afdd))
* **assessment:** :sparkles: log tool selection in TerraformAssessTool ([2fae9bc](https://github.com/arkwarden-io/arkwarden-refactor/commit/2fae9bc72259049d6188e9910ce7d49fc665fd94eb492e59db6a5163d78f69cf))
* async terraform tooling, module findings on the call, safer refactor runs ([94497e6](https://github.com/arkwarden-io/arkwarden-refactor/commit/94497e65c33c61843da8209b271a3568c1041d4aafe6e121176fe064a4d3efb4))
* **claude:** :sparkles: verify against Claude 2.1.195 ([049f8da](https://github.com/arkwarden-io/arkwarden-refactor/commit/049f8dad7cb512db645eabd413a33cdec7f35cd8468c9e81933ccafb1fc37ea3))
* close the Terraform review loop — verdict, apply command, self-resolving threads and a required-check gate ([e9200d1](https://github.com/arkwarden-io/arkwarden-refactor/commit/e9200d12b4f6e22e0f9fbd1e8e1d92824bf3409a7f976f88b1738c47d1904699))
* **cloud:** report the findings gate on runs without a pull request, with inconclusive when it could not decide ([#178](https://github.com/arkwarden-io/arkwarden-refactor/issues/178)) ([bf1cf0d](https://github.com/arkwarden-io/arkwarden-refactor/commit/bf1cf0dc1861abb13b5c3e93c0bf8dc992ee9e6eb42057463e65ccc7a2d106ea))
* **cloudReport:** :sparkles: add cyberEssentialsScore ([6b84121](https://github.com/arkwarden-io/arkwarden-refactor/commit/6b84121d87a7633645cfdec25022ce8f9677ec67118991c6776ab5cf732158c3))
* **cloudReport:** :sparkles: add policy, dependency and cost run modes ([cd899f3](https://github.com/arkwarden-io/arkwarden-refactor/commit/cd899f35d04c975e1791f0d4c6ea1fe532282af26f51a07a80f780eb9c59b4d6))
* **cloudReport:** :sparkles: report findings to Terramend Cloud ([58d16ca](https://github.com/arkwarden-io/arkwarden-refactor/commit/58d16cacf4c2a2991c847e0b3313c01f39ccc51a70ff53ed13c1df6773464c83))
* **compliance:** :sparkles: add framework crosswalk and eIDAS mappings ([8704bf5](https://github.com/arkwarden-io/arkwarden-refactor/commit/8704bf56ac3c8c8193eee31f251e93477a71f460d6644f2b8d05f557fef74b94))
* **consolidation:** enhance module call handling in consolidation groups ([77316e5](https://github.com/arkwarden-io/arkwarden-refactor/commit/77316e5dbd3c0cc2988a6f901bbb539874df0c20820335c37c07d521525fbd4e))
* **contracts:** align the crosswalk, report and policy-rule contracts ([#21](https://github.com/arkwarden-io/arkwarden-refactor/issues/21)) ([9556826](https://github.com/arkwarden-io/arkwarden-refactor/commit/9556826ea3e7493258af4ce44b13eda9a53d35ae198946419dcf64143464222b))
* **cost:** implement per-run cost quota and related error handling ([dd3d177](https://github.com/arkwarden-io/arkwarden-refactor/commit/dd3d17749c4f900ba287b35e9f125fef81809b1ca169ae0f5b206a236b29b9dd))
* **crosswalk:** :sparkles: add required controls compliance gate ([9964b67](https://github.com/arkwarden-io/arkwarden-refactor/commit/9964b67fe07c616efa55455852fc0cce156b26b0c06623ebca34d4f843c1c8cd))
* **crosswalk:** :sparkles: resolve payloads for required controls ([a28e03e](https://github.com/arkwarden-io/arkwarden-refactor/commit/a28e03ee2c0809a180ee8d18bc2afb61f19c480ad891c21331c7f12707a01e30))
* **cspm:** add Prowler check to static rule crosswalks for Azure and Google Cloud ([#184](https://github.com/arkwarden-io/arkwarden-refactor/issues/184)) ([0d9cf31](https://github.com/arkwarden-io/arkwarden-refactor/commit/0d9cf312761e6b5d68a20f0522f0a5d436538457a889300cb8522eb14d2706d3))
* **cspm:** give each mapped cloud finding a fix target and a proof, with a Prowler check to static rule crosswalk for AWS ([#182](https://github.com/arkwarden-io/arkwarden-refactor/issues/182)) ([def6721](https://github.com/arkwarden-io/arkwarden-refactor/commit/def67216d86eea0fe992d8d4ee7fdb2ba47089a2942e85d65f01c057c1e5859f))
* **cspm:** join scanner findings to Import's OCSF inventory to name the Terraform address and file ([#180](https://github.com/arkwarden-io/arkwarden-refactor/issues/180)) ([e6f962a](https://github.com/arkwarden-io/arkwarden-refactor/commit/e6f962aacfd7c974a17aafde749ddbdf55afdaac978048050d738a3f612a2bbc))
* **cspm:** read Checkov's own report of skipped checks so a skip is never taken for a cleared cloud finding fix ([#185](https://github.com/arkwarden-io/arkwarden-refactor/issues/185)) ([9a83bf8](https://github.com/arkwarden-io/arkwarden-refactor/commit/9a83bf8e69237e83680c24d0c863f4cd6dbfa5a7cef1ce3ad2956529c0191d4c))
* **cspm:** report each cloud finding's Prowler uid, passing checks and whether Import can take its resource on ([#186](https://github.com/arkwarden-io/arkwarden-refactor/issues/186)) ([4b6bc73](https://github.com/arkwarden-io/arkwarden-refactor/commit/4b6bc734b9ec29616bc9067f58753a3e8bc886ee0dcf0709838c497139be2724))
* **docs:** :sparkles: document the required_controls action inputs ([e8633cf](https://github.com/arkwarden-io/arkwarden-refactor/commit/e8633cf727e8c7a5fa72625c0c6ea67dcd61d9b62d014d3c41c77fa0b6e8a80f))
* **docs:** keep the web app's Action pin on the latest release commit ([#189](https://github.com/arkwarden-io/arkwarden-refactor/issues/189)) ([a6a19ee](https://github.com/arkwarden-io/arkwarden-refactor/commit/a6a19ee88f01812c8cfc3062fcb57278904c676d31099f51d2da12c37958ebb1))
* enhance cloud report functionality with idempotency and retry logic ([f3c8f7c](https://github.com/arkwarden-io/arkwarden-refactor/commit/f3c8f7c435eeb6735ad01afa64c5d4984e2422fa17d459c4e734ea225efdb004))
* enhance dependabot configuration with cooldown settings for package updates ([41245c4](https://github.com/arkwarden-io/arkwarden-refactor/commit/41245c49168821d276fbbf07d1ca6de2b4d1bd8659f80a5562a498f350a0875b))
* enhance egress isolation handling in scanner tools ([0e786ea](https://github.com/arkwarden-io/arkwarden-refactor/commit/0e786ea079eb19ee98bb58cbf2b5833e431b7af9d62a15fcdf27d6381ff0fec5))
* enhance module extraction and PR handling ([6eeac3f](https://github.com/arkwarden-io/arkwarden-refactor/commit/6eeac3fbddc20a3e1fd2ac12eb4fb8b59208f35d93679d43d5cd1d5a8f1d11a2))
* enhance policy gate handling and improve test coverage ([41cecad](https://github.com/arkwarden-io/arkwarden-refactor/commit/41cecadc039535417326534b33ba84763405154e0155e5ed08e094a96d3c2be0))
* enhance provider upgrade process with value change detection ([40ae43a](https://github.com/arkwarden-io/arkwarden-refactor/commit/40ae43ae8e47f73bd50e06ad4601b312f21f8b148a4f4f9825605480babac56f))
* enhance review and scanning functionality with new tests and improved handling ([c93391d](https://github.com/arkwarden-io/arkwarden-refactor/commit/c93391dd37a7f5017c665da4227a62f8913b0f9f9bb7c45dda23ec0336cf4abd))
* enhance run context with policy rules availability and improve error handling ([f7190b8](https://github.com/arkwarden-io/arkwarden-refactor/commit/f7190b85ee4c858c1804c450e4ce0688d63df91643db339205b796138499b610))
* enhance standards reporting and scanner handling ([deecd7e](https://github.com/arkwarden-io/arkwarden-refactor/commit/deecd7ee8c7e8d12d637941ca598c0267f8f45fd511f7b1cce9c187bb306d298))
* enhance support for .tofu files in Terraform processing and guardrails ([fc22e8d](https://github.com/arkwarden-io/arkwarden-refactor/commit/fc22e8dc2ec2de035281b5973044b1f41d4e71abc4df0b8cf2d228f1f8fd64b1))
* enhance telemetry functionality and add tests ([e136247](https://github.com/arkwarden-io/arkwarden-refactor/commit/e136247417c4fed641ab5c46916f90f064e8975206181f42fab155373be84df8))
* enhance terratag functionality and error handling ([27aec1b](https://github.com/arkwarden-io/arkwarden-refactor/commit/27aec1bcfaa85dcd8562817449f4c35e19d28f99d9b1affdb8a250f2e4c40b93))
* enhance validation rules and error handling in policy rules and reports ([81c17ff](https://github.com/arkwarden-io/arkwarden-refactor/commit/81c17ff61415eaf6aa6dc27cc42427467c03243dd26f07728356ee231f97f66a))
* **evidence:** :sparkles: generate backend-free evidence bundles ([094f900](https://github.com/arkwarden-io/arkwarden-refactor/commit/094f900e36cd1d20fc0ebcfe938b10868b9b9af4045d16ede2ab0f48b4d49610))
* **evidence:** sign the run's evidence as a Sigstore message-signature bundle and upload it to the Cloud ([#190](https://github.com/arkwarden-io/arkwarden-refactor/issues/190)) ([2779092](https://github.com/arkwarden-io/arkwarden-refactor/commit/2779092d8a53366d85e3e9362deb19a1f94cb84e080fa4759b884ead0cf6a5b6))
* **examples:** :sparkles: add the remediate-dispatch example ([216d612](https://github.com/arkwarden-io/arkwarden-refactor/commit/216d6126565ce602e07f801a06cf51c1d3726faa407cb892be289ccffbf3983b))
* **findings:** :sparkles: add suppressions and CVSS-anchored severity ([d9d7a4b](https://github.com/arkwarden-io/arkwarden-refactor/commit/d9d7a4b24751504ca68d21890404030a9b39633047789cfe46a54edb236c1deb))
* **fixMemory:** :sparkles: add reusable proven-fix memory ([0a32632](https://github.com/arkwarden-io/arkwarden-refactor/commit/0a326321a800dff17bba2f170dc6829c086642e7b3d61cdc4bafbf37f9d12838))
* **gate:** add block_on_inconclusive to fail the step when a gate could not reach a verdict ([#177](https://github.com/arkwarden-io/arkwarden-refactor/issues/177)) ([347957c](https://github.com/arkwarden-io/arkwarden-refactor/commit/347957c39a59b75e5c68113a33086d05663785a99d7aa0019d857b8d0dd69eb0))
* **guardrails:** :sparkles: retire the GenerateTerraform mode ([ccdcc53](https://github.com/arkwarden-io/arkwarden-refactor/commit/ccdcc53bf1388ff625e46749979e96ca74151f33af4e913a37ee444ffaadabf9))
* **i18n:** :sparkles: add support for localized user-facing prose ([1b891f4](https://github.com/arkwarden-io/arkwarden-refactor/commit/1b891f410c58643023a34ecc65e1e77cbd8ef9df0d4405aeb83dd61a38ebbdbb))
* implement matchesRouteSentinel utility for consistent route matching across agents to reduce duplication ([fc079ba](https://github.com/arkwarden-io/arkwarden-refactor/commit/fc079ba59c7fd7b85bcb5e65211d8d8f5296b9cb6307139f8a517934a72949b9))
* implement module catalogue precedence for internal vs public modules ([3ed6e0a](https://github.com/arkwarden-io/arkwarden-refactor/commit/3ed6e0a87e59562240757f5fcb869f667e08baaf376a6cee458e9ca86ae3d5d2))
* implement subagent limits and mode scoping for improved resource management ([f9f95aa](https://github.com/arkwarden-io/arkwarden-refactor/commit/f9f95aa150d8415336ed9f0a4221d5e221b6ac637caff8e7738d4f31430906cc))
* implement terraform_tag tool for in-place tagging of resources with allowed paths enforcement ([42a3241](https://github.com/arkwarden-io/arkwarden-refactor/commit/42a3241b92e34ca74a1e9c4d7158e91ea1ec849d325571786038872ec2ad2215))
* **mcp:** :sparkles: add a per-run bearer token for MCP auth ([d4c5cc4](https://github.com/arkwarden-io/arkwarden-refactor/commit/d4c5cc421482115a38a8a23a22c2ad426cbdf4a996562b89f508564c79cd987c))
* **mcp:** :sparkles: integrate HashiCorp terraform-mcp-server ([aca914f](https://github.com/arkwarden-io/arkwarden-refactor/commit/aca914f67433c57d27ad8fdc5b85c65683214ac03fd46122d88b2e3fffde914a))
* **normalization:** :sparkles: add candidate detection and action pins ([4679ae2](https://github.com/arkwarden-io/arkwarden-refactor/commit/4679ae2f952d35754b6dd09c3f7fe23787b99eada98d28a3295531382b15a5f0))
* opt-in betterleaks secret scan, checkov severity table, refactor proof fixes ([a1f2f04](https://github.com/arkwarden-io/arkwarden-refactor/commit/a1f2f04043d10531656dd586076df64162076b3f1d4ebce0c5d50f5926a26fc8))
* **policy-gate:** implement policy gate evaluation and reporting ([bb12189](https://github.com/arkwarden-io/arkwarden-refactor/commit/bb12189a19ca1a11b82b220a276072f8dcf1f7d9504ce68ae4e26c0015481cab))
* **postRun:** :sparkles: handle unsubmitted TerraformCodeReview runs ([890093a](https://github.com/arkwarden-io/arkwarden-refactor/commit/890093af56418bff72ad175036a8978b8f47df487c438cde78588d9fd0363baf))
* **proxy:** :sparkles: handle enterprise models in the managed proxy ([54fbccb](https://github.com/arkwarden-io/arkwarden-refactor/commit/54fbccb570cd1fd9d5505d1e9795be2af041bb33788674295a6aff2090eac2df))
* **proxy:** :sparkles: implement managed proxy routing for PAYG plans ([99b4c5f](https://github.com/arkwarden-io/arkwarden-refactor/commit/99b4c5f228ce54e79ecf7c5d098243bcb258111537c7ec3f1ff9e73582f27371))
* **redact:** :sparkles: add sink-independent secret redaction ([dd8fbd7](https://github.com/arkwarden-io/arkwarden-refactor/commit/dd8fbd76417906a2d3e76b4d5bd11bdaae0b400b5a87459a2cef4b33c65b9ebf))
* redeem a run token claim instead of taking the run token as a job output ([#135](https://github.com/arkwarden-io/arkwarden-refactor/issues/135)) ([617934f](https://github.com/arkwarden-io/arkwarden-refactor/commit/617934f40c1a72eda69f418ee7ffcbd402919f4b17de1f7403f5e3bddcd33fee))
* refactor agent execution with watchdogs and prepare runtime phases ([2c0b8b2](https://github.com/arkwarden-io/arkwarden-refactor/commit/2c0b8b234bd292b75a160b059fec9d0d34f41d71d7dad02d5443ee08d54c2f13))
* refactor agent usage types and improve subprocess output handling ([bcf76de](https://github.com/arkwarden-io/arkwarden-refactor/commit/bcf76dec39cc2277c54096a0b227e4ac4ebf4911ae7586aed22db12a4c3cbf8f))
* refactor policy authoring and testing modules ([cbd5c8a](https://github.com/arkwarden-io/arkwarden-refactor/commit/cbd5c8a6c568279e42a8bbeace13eedfb06f1d75372c969bce09303e0d71de13))
* refactor Terraform workspace handling and improve code organization ([6227159](https://github.com/arkwarden-io/arkwarden-refactor/commit/62271592101f0aecc68656464fd02ef39fe28eaeafe60f857987eee308db1ce2))
* **refactor:** :sparkles: add keys-free equivalence proof ([f95a0a9](https://github.com/arkwarden-io/arkwarden-refactor/commit/f95a0a9ec2d38264a29b5cb28c9ba186f22ce1b9f3e8089a825a8d08e91442ed))
* **refactor:** enhance attribution for git-sourced modules and improve version guard logic ([016d7af](https://github.com/arkwarden-io/arkwarden-refactor/commit/016d7aff03409031c564dcdfc90fffe6796e3fe0386ae43c47ebc2bda8f0a403))
* **refactor:** fold repeated resources into one for_each, kept only where a plan shows nothing but moves ([#206](https://github.com/arkwarden-io/arkwarden-refactor/issues/206)) ([a7eb4ed](https://github.com/arkwarden-io/arkwarden-refactor/commit/a7eb4ed877f9c1b6cb96a98766d28d647ecbdf97b1a9974bdccd99851f063830))
* **registry:** :sparkles: add module lookup and search functionality ([7d65e52](https://github.com/arkwarden-io/arkwarden-refactor/commit/7d65e52a16b764823883645d6e15bb5b791492166d3c1faeddcd2f694c3a5c8d))
* **remediation:** :sparkles: add org-specific remediation policies ([0e06593](https://github.com/arkwarden-io/arkwarden-refactor/commit/0e06593057bfeb97bdae223258bef158196693a3f4585a7fa56e4bad0759981a))
* **remediation:** :sparkles: add PR caps, grouping and zombie detection ([4346649](https://github.com/arkwarden-io/arkwarden-refactor/commit/434664928b770110996ae4dff1a7a0afd4cb6dae077695c1bf90cc2c9a4b487d))
* **repo:** :tada: initial commit ([0232857](https://github.com/arkwarden-io/arkwarden-refactor/commit/02328573bac0540b60bbe5f3df05b6321b5e9f84a36cafaaae71820c4e54acd0))
* **resolve-conflicts:** :sparkles: add a merge conflict resolution mode ([629f6b4](https://github.com/arkwarden-io/arkwarden-refactor/commit/629f6b46f481fbbd83fc43c7b71985ac8ada72d8e33611f7698f9aa8c6ee0ad8))
* review customer Terraform pull requests against their base ([a327b3a](https://github.com/arkwarden-io/arkwarden-refactor/commit/a327b3a82f563e86d4421174760944269f32fca1256c57149ebf3d3a61949d79))
* **review:** :sparkles: add FP filtering, eval harness and SARIF output ([56a470e](https://github.com/arkwarden-io/arkwarden-refactor/commit/56a470e2cf4ce710ec463bc5727b7beb3d178d3bf54e876e3318c5fb47398e1f))
* **review:** :sparkles: add the request_changes review type ([b18a06a](https://github.com/arkwarden-io/arkwarden-refactor/commit/b18a06a2b0bdacaeb5d231b35b711e55ae662263ac83f1f787c54388ad6ed18d))
* **review:** add an opt-in diagram of the changed resources, with findings marked by severity ([#163](https://github.com/arkwarden-io/arkwarden-refactor/issues/163)) ([eb99903](https://github.com/arkwarden-io/arkwarden-refactor/commit/eb99903f6bc562a9c9f3d0a95efc5cc01efda54511b6397c450c1c489ac6d435))
* **review:** bring back pr_approve, bound to the reviewed PR ([#160](https://github.com/arkwarden-io/arkwarden-refactor/issues/160)) ([bc52d2e](https://github.com/arkwarden-io/arkwarden-refactor/commit/bc52d2e229513d7ac369345ff33468383cd51feb9fea01b97f089d706474801d))
* **review:** limit inline review comments and name renames without moved ([#47](https://github.com/arkwarden-io/arkwarden-refactor/issues/47)) ([439ecf6](https://github.com/arkwarden-io/arkwarden-refactor/commit/439ecf61bbd70a49105bb3a1e326105e33ca592750064f30abb80f48a7fb8aea))
* **scanners:** :sparkles: add attachSourceSnippets ([490db29](https://github.com/arkwarden-io/arkwarden-refactor/commit/490db29b915fc4c0b2db494d571ea39bb3b459563d15120f36638cb2d215711c))
* **scanners:** :sparkles: add the buildConcern helper ([e10a3de](https://github.com/arkwarden-io/arkwarden-refactor/commit/e10a3de14090ce0967be8aede324e97e91545d49b3727724f9137b30239c137b))
* **scope:** :sparkles: validate scoped targets on REST write tools ([5cdbdcc](https://github.com/arkwarden-io/arkwarden-refactor/commit/5cdbdccde9591c971edafd19a87271d64e8a5b88f360448d9d3573fbaff6b51c))
* **security:** :lock: cap subprocess resources and gate git args ([793b664](https://github.com/arkwarden-io/arkwarden-refactor/commit/793b6646ad268d2aeb462208ce303f2fe536bfabbf55d65152363fb89a2a6f2a))
* **security:** :lock: harden supply chain and agent input boundaries ([6e12935](https://github.com/arkwarden-io/arkwarden-refactor/commit/6e12935eff98d41721370f510827ac98291af68e9340e1299be724865a62fc46))
* **security:** :sparkles: add keyless Sigstore attestation support ([894b416](https://github.com/arkwarden-io/arkwarden-refactor/commit/894b416e25e56ca7e20cf8cddf9005c334b191d9f56c496278cc34d8203eea62))
* **security:** refuse the agent's web fetch to hosts off an allow-list ([#124](https://github.com/arkwarden-io/arkwarden-refactor/issues/124)) ([3042ff1](https://github.com/arkwarden-io/arkwarden-refactor/commit/3042ff13fb690afcaf90f94a0c13b58790e1f5e4a18c04b424b9f45bf25f1e51))
* **security:** run the agent job without id-token, with the run token minted by a separate identity job ([#131](https://github.com/arkwarden-io/arkwarden-refactor/issues/131)) ([0346ff7](https://github.com/arkwarden-io/arkwarden-refactor/commit/0346ff7416f520b82d27a282641ab33924677d6dbefcdbb6a6110c159cddbf94))
* **shell:** :sparkles: handle timeouts under sudo-unshare ([633a5ef](https://github.com/arkwarden-io/arkwarden-refactor/commit/633a5ef7651a3f11f6c2880225c6c538965ba68f321ef7ec5bef467fd748c868))
* **staleFix:** :sparkles: self-heal stale remediation PRs ([03df836](https://github.com/arkwarden-io/arkwarden-refactor/commit/03df83674095c6df9b9764c9047bd60ebad4b60713bbc0c34f8248694aebfd39))
* **terraform:** :sparkles: add a native HCL rule engine ([67215eb](https://github.com/arkwarden-io/arkwarden-refactor/commit/67215eb528c605dbfd6d53c4914dbbaa9fe66972cb7a4ebb16660a5a1d68b396))
* **terraform:** :sparkles: add cost estimation and upgrade packs ([12407d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/12407d789e55fd5cbf0652f68655e599ebff0a97fb4f31d5a7f28ea8fca342c2))
* **terraform:** :sparkles: add drift detection and ingestion tools ([6f46e35](https://github.com/arkwarden-io/arkwarden-refactor/commit/6f46e35b7b2bb1ea35232e1a194ee23533de920105aa91172d0d5c9f7fe5dc62))
* **terraform:** :sparkles: add snippets and doc links to scanner output ([7a576fe](https://github.com/arkwarden-io/arkwarden-refactor/commit/7a576fe71444c39e77417fc39a6cf3c45627909e4d0b837e6b66c45874035ab2))
* **terraform:** :sparkles: add validation and remediation tools ([60253d1](https://github.com/arkwarden-io/arkwarden-refactor/commit/60253d1cea1110e7c2ba6b80d01c75c6051d2753763f015824ca7fd67d3878ee))
* **terraform:** :sparkles: enhance module lookup for private registries ([9366b42](https://github.com/arkwarden-io/arkwarden-refactor/commit/9366b423bccbf3b3c8db1954918e40ece2a52d83a5f63dc5f90e156046fe433a))
* **terraform:** :sparkles: implement OSCAL Assessment Results emitter ([27c57fe](https://github.com/arkwarden-io/arkwarden-refactor/commit/27c57fe4cf911deaaf420439a6bec86bc2eb7e1bb1bd43aa5c04550ab2deb433))
* **terraform:** :sparkles: rework subprocess handling, add paths util ([36d1196](https://github.com/arkwarden-io/arkwarden-refactor/commit/36d1196ba1ce3ac2904d0735d4149a415c5bb2eeb5879f8e533a93a3307e3d5d))
* **terraform:** :sparkles: track state-only moves in plan parsing ([487ef73](https://github.com/arkwarden-io/arkwarden-refactor/commit/487ef73b6536d5be9cbf2fdaf6ad88ec7b2f19246fc5e6985506a7b266b17a67))
* **terraform:** :sparkles: unify tool selection and licensing gate ([d05b171](https://github.com/arkwarden-io/arkwarden-refactor/commit/d05b1717d8f00ae0a82edca7bd2d2177bf08d63d41ea421d9c8e22ed2d755076))
* **terraform:** add dialect detection, transform packs and cost analysis ([#19](https://github.com/arkwarden-io/arkwarden-refactor/issues/19)) ([0f29ed8](https://github.com/arkwarden-io/arkwarden-refactor/commit/0f29ed81968b1f285477e59f853e7e62f3f9a2f9b46a3d746ed51a74b312396d))
* **terraform:** add root consolidation and harden refactor gates ([f3b8228](https://github.com/arkwarden-io/arkwarden-refactor/commit/f3b8228aac4500d32bcf4abfac3625b0a6fbb7b77059d601982b55947f259b3e))
* **terraform:** add support for reading fetched registry module directories ([2e28003](https://github.com/arkwarden-io/arkwarden-refactor/commit/2e28003383781108390b1e43736104891d15e5b61c81201188c7c3a25283c339))
* **terraform:** implement caching for parseBlocks and enhance tree reading limits ([c262f5f](https://github.com/arkwarden-io/arkwarden-refactor/commit/c262f5f9adf3dd020c8b185c9d163b66b54ba29c523ad4bc33255a114d2ef231))
* **terraform:** implement tree layout for variable file mapping and root module resolution ([dc2b043](https://github.com/arkwarden-io/arkwarden-refactor/commit/dc2b043b2ede34154f9f6ffb7c0e60aa586143c58b175a4782f41bafc612bd75))
* **terraform:** introduce asynchronous subprocess handling and refactor tools ([3b305a2](https://github.com/arkwarden-io/arkwarden-refactor/commit/3b305a2b922f0531d6230db5fba9e94c126dc62646fc63482021ebf0105353d4))
* **terraform:** leave examples and reusable-module repos alone in Refactor ([#58](https://github.com/arkwarden-io/arkwarden-refactor/issues/58)) ([1936daf](https://github.com/arkwarden-io/arkwarden-refactor/commit/1936dafb6205e150b91936bcabe0c71be231f0c1b02929bd6a05523199ea323d))
* **terraform:** report a credential written into the configuration ([#54](https://github.com/arkwarden-io/arkwarden-refactor/issues/54)) ([971d829](https://github.com/arkwarden-io/arkwarden-refactor/commit/971d829796edfc97e0cdd641b367174bf4ee7ecf6fe4c604ccf19c357652a06f))
* **tests:** :sparkles: add language tagging for IaC scanners ([9633cd8](https://github.com/arkwarden-io/arkwarden-refactor/commit/9633cd805e675c115fcb7d2381bf389b5c24efe84d050cd03f63f70eddc06f6b))
* **tests:** add comprehensive unit tests for Codex OAuth, OpenCode models, Vertex credentials, learnings persistence, GitHub workflow patching, and tarball caching ([10ff473](https://github.com/arkwarden-io/arkwarden-refactor/commit/10ff47325f14e88bf78aaacad81323e385fa2bccd56283b55c955d59af5b6a4f))
* update GitHub Actions workflows to support @infraweaver-io/* packages from GitHub Packages ([53a0ccc](https://github.com/arkwarden-io/arkwarden-refactor/commit/53a0ccc7fd095904ac151ca7506fdd9622b40e6f3a9f505f01f1c13d8b4b7c2a))
* update model documentation and improve test coverage for subagent models ([d583653](https://github.com/arkwarden-io/arkwarden-refactor/commit/d583653dab62b80417bbb9e4fab22ee43117be957849e194dbd301ba98133f91))
* **utils:** :sparkles: add change-impact and TOON encoding ([cf7886a](https://github.com/arkwarden-io/arkwarden-refactor/commit/cf7886a0435cc919b30e454b7b28ae2132a0b0235b489c05baefd310265fc9d6))
* **utils:** add the activity feed and split the terraform suite ([#16](https://github.com/arkwarden-io/arkwarden-refactor/issues/16)) ([23fdf49](https://github.com/arkwarden-io/arkwarden-refactor/commit/23fdf4948fccf40e331e6b550061c972ff8f21ac8da04be8bdefcf9f9fccab2d))
* **workflows:** :sparkles: add a daily security scan workflow ([01551ed](https://github.com/arkwarden-io/arkwarden-refactor/commit/01551edc9d84df9870ea1f0046b6c11e75da330b92fd0559cbf891c34f4c6ac7))
* **workflows:** :sparkles: add cost and modernize workflows ([7873072](https://github.com/arkwarden-io/arkwarden-refactor/commit/78730728999f893ab6602fdee401a259a7a4680a57f742e2a7c1922e946dadfb))
* **workflows:** :sparkles: cut the read-only gate timeout to 30m ([674d330](https://github.com/arkwarden-io/arkwarden-refactor/commit/674d330211b24a71943fb435790294148dca76232d0dbd4da01c49370a4195b8))


### Bug Fixes

* **agents:** abort the server turn before a salvage or retry, refuse an oversize prompt and stop blocking on spawns and event dumps ([#122](https://github.com/arkwarden-io/arkwarden-refactor/issues/122)) ([5947b02](https://github.com/arkwarden-io/arkwarden-refactor/commit/5947b026356f68da7f679868f4911626fdb19396e3c793ed4ac3ef75f25f4313))
* **agents:** count cache reads at their price against the token quota ([#55](https://github.com/arkwarden-io/arkwarden-refactor/issues/55)) ([736ca42](https://github.com/arkwarden-io/arkwarden-refactor/commit/736ca42cbdf43e4387aa3e443bf938612f9767d2785545569e3e04d308616319))
* **agents:** count opencode reasoning tokens against the token quota ([#71](https://github.com/arkwarden-io/arkwarden-refactor/issues/71)) ([3557b7e](https://github.com/arkwarden-io/arkwarden-refactor/commit/3557b7e1000b1b2b0ae1d0f334327a40a96bdcc7f69ad7b927a6595ae4b63b92))
* **agents:** count the managed route's billed cost against max_run_cost_usd ([#133](https://github.com/arkwarden-io/arkwarden-refactor/issues/133)) ([c4b3fc5](https://github.com/arkwarden-io/arkwarden-refactor/commit/c4b3fc5e2cfa159f8c14d4ebb0d2b1266ec06984803c236d31437ea51ddfb72c))
* **agents:** keep tool quirks out of learnings and wait for background subagents at stop ([#200](https://github.com/arkwarden-io/arkwarden-refactor/issues/200)) ([28bc69d](https://github.com/arkwarden-io/arkwarden-refactor/commit/28bc69dec89160910a499bf6189cbb7c4b07b33cd56ad602eaacb1220754aff0))
* **agents:** mint the managed-model proxy token again before it lapses or after a 401 ([#132](https://github.com/arkwarden-io/arkwarden-refactor/issues/132)) ([9a3c45a](https://github.com/arkwarden-io/arkwarden-refactor/commit/9a3c45aca16ca199e7b547c011fddad59b4eced82f045cab12d51bd155c5aca2))
* bound GitHub requests, refuse unreadable limits and keep opencode subagents read-only ([#109](https://github.com/arkwarden-io/arkwarden-refactor/issues/109)) ([99e0d87](https://github.com/arkwarden-io/arkwarden-refactor/commit/99e0d871bc80b5c0c1836bbebbe2e61e1ca2a38bb555b386a82dd55449d893a7))
* **build:** add the @stryker-mutator/vitest-runner patch the lockfile pins ([9d774a8](https://github.com/arkwarden-io/arkwarden-refactor/commit/9d774a86cdd1e980c0a206cff1440bd2bce9267ab27e28e166cb8f4408d433ad))
* carry over the 7 October audit fixes ([#105](https://github.com/arkwarden-io/arkwarden-refactor/issues/105)) ([3f3500f](https://github.com/arkwarden-io/arkwarden-refactor/commit/3f3500f830f2fb96af8948a190c54d01e74b51c60f0bc09d61b82dd0248a11fa))
* **ci:** :bug: use pnpm run sbom to avoid pnpm's native sbom command ([1f6b320](https://github.com/arkwarden-io/arkwarden-refactor/commit/1f6b3209fafeb8bdd0960f4d38050f02aef2616f7d5fe364ce093bc55bf4617f))
* close the sandbox-escape chain (fork Terraform, shell sudo, run-context, native reads) ([#103](https://github.com/arkwarden-io/arkwarden-refactor/issues/103)) ([a78df5a](https://github.com/arkwarden-io/arkwarden-refactor/commit/a78df5a61ec41b44f8c16bd375a6ecd1006f89e1293c2024365a5647c97b8cff))
* **cloud:** check the run-context response shape, read push-gate files by object id in one git batch and keep the i18n strings in one table ([#139](https://github.com/arkwarden-io/arkwarden-refactor/issues/139)) ([f6c12f1](https://github.com/arkwarden-io/arkwarden-refactor/commit/f6c12f1d5a0775b50ee261f129924da164f30541de0653351e0e900972cf2bcd))
* **cloud:** prove the run with the job's OIDC token when redeeming a run-token claim ([#162](https://github.com/arkwarden-io/arkwarden-refactor/issues/162)) ([488c08b](https://github.com/arkwarden-io/arkwarden-refactor/commit/488c08baa61bb8e2272a2258366edb21b3c841f1eb2a8c2ca4daefaecff906c9))
* **cloud:** redeem a run token claim without sending the GitHub job token ([#154](https://github.com/arkwarden-io/arkwarden-refactor/issues/154)) ([18fa5c6](https://github.com/arkwarden-io/arkwarden-refactor/commit/18fa5c6eed8f322e60a3b5d708e059dce0438e7d0c0fb41290eeaa1ce81d8030))
* **cloudReport:** :bug: improve reportToCloud error handling ([df83fed](https://github.com/arkwarden-io/arkwarden-refactor/commit/df83fed26d6c7061835c779bba5ac4ce1e2b5d6c8c27615e4850980734d2328d))
* **cloudReport:** :bug: log why a cloud report was skipped ([214afea](https://github.com/arkwarden-io/arkwarden-refactor/commit/214afea89ad0b7916f23ac36ec573ab209ad649ee654a70b8b0ca63478a766a4))
* **cloudReport:** :bug: update OIDC audience for cloud reporting ([ddd368b](https://github.com/arkwarden-io/arkwarden-refactor/commit/ddd368bd1c52f422c8f0eed3e1bec893a13b8edec6c1430e2b36b05fdfccdade))
* **cloud:** warn when run context is refused for a missing scope ([#159](https://github.com/arkwarden-io/arkwarden-refactor/issues/159)) ([0eb867b](https://github.com/arkwarden-io/arkwarden-refactor/commit/0eb867b940452717eb4a45eec3c45da4521e7170f8ee9eba23883f3eb2c663ba))
* **comment:** :bug: resolve double-escaped characters in comment bodies ([e8f9102](https://github.com/arkwarden-io/arkwarden-refactor/commit/e8f9102866e6810be281acf91225e200e67314f56739749e7b31d509340fb45a))
* **copy:** name the Action instead of the engine in text users read ([#176](https://github.com/arkwarden-io/arkwarden-refactor/issues/176)) ([86cc10b](https://github.com/arkwarden-io/arkwarden-refactor/commit/86cc10bb6d8f1b89799263bc72054182604acd16e5b9c7be0cb3de341974b93a))
* **cspm:** bound and disambiguate untrusted cloud-finding inputs, and never read an unreadable skip file as no skip ([#188](https://github.com/arkwarden-io/arkwarden-refactor/issues/188)) ([33bac49](https://github.com/arkwarden-io/arkwarden-refactor/commit/33bac495bc88429512ebf0b607889d35e010f68a0c767520cf20287d42cf8461))
* **cspm:** never read a deleted resource, a moved rule or a skipped rule as a cleared cloud finding fix ([#183](https://github.com/arkwarden-io/arkwarden-refactor/issues/183)) ([896ca6c](https://github.com/arkwarden-io/arkwarden-refactor/commit/896ca6c42a75e8087e09dfdb54975044e8969da028adc111a4adb1db3a9fbe87))
* **cspm:** refuse a findings feed that is not a regular file and show workspace-relative paths ([#181](https://github.com/arkwarden-io/arkwarden-refactor/issues/181)) ([5dec35a](https://github.com/arkwarden-io/arkwarden-refactor/commit/5dec35a6b09c5b0d120235318099d2f2dac62b65710e0a268b57a21dae6bf892))
* **dependencies:** :bug: update TypeScript to version 7.0.2 ([7236e7d](https://github.com/arkwarden-io/arkwarden-refactor/commit/7236e7de004bfb1de1c277297be13c2a3d35008c73c1adad4cec4ff1f959d182))
* **docker:** forward an allow-list of host variables to the container and stop reading the parent directory's env file ([#149](https://github.com/arkwarden-io/arkwarden-refactor/issues/149)) ([1fe0a57](https://github.com/arkwarden-io/arkwarden-refactor/commit/1fe0a57e3fb20d0b9639e5fd8b72ec445ae23b85607f4c8a73229df068691d8f))
* **docs:** compare data, not bytes, in the action-inputs drift guard ([#17](https://github.com/arkwarden-io/arkwarden-refactor/issues/17)) ([6e423b3](https://github.com/arkwarden-io/arkwarden-refactor/commit/6e423b3bbfe6c5cc4b50046171c9a6c67558a42003fe9cd27ab63e6c03d79afd))
* enhance proxy model handling and update environment configuration ([9558a83](https://github.com/arkwarden-io/arkwarden-refactor/commit/9558a831b55afc713387f5552c8b9d80fb11f50644157f6cf549dc75bacf9c5e))
* **examples:** fail the required review check when review did not run ([#158](https://github.com/arkwarden-io/arkwarden-refactor/issues/158)) ([4f8d92c](https://github.com/arkwarden-io/arkwarden-refactor/commit/4f8d92cacd09abc2aabe07a6ff52126a6940b754203bb269d9a8bf5dc7fef905))
* forbid network-set prApproveEnabled, correct the shell default docs and stop fetching the skipped baseline package ([#153](https://github.com/arkwarden-io/arkwarden-refactor/issues/153)) ([b1117d9](https://github.com/arkwarden-io/arkwarden-refactor/commit/b1117d95e04e4b1dba63c0b98252f6765bd00c9078088388ab52aacbef7a9a26))
* **gate:** treat a crashed gate as inconclusive and reject an unreadable block_on_inconclusive ([#187](https://github.com/arkwarden-io/arkwarden-refactor/issues/187)) ([a6e8fb0](https://github.com/arkwarden-io/arkwarden-refactor/commit/a6e8fb021dbe17fd0e531cfa70c29c92b7ca9ecd815a156d0e446fb8686da574))
* **git:** push full refspecs, pin the run-start commit and read git without user config ([#106](https://github.com/arkwarden-io/arkwarden-refactor/issues/106)) ([00a52f9](https://github.com/arkwarden-io/arkwarden-refactor/commit/00a52f9097f3a10f9dae325d945e9059b2124e25abe3f275da4ca5ea91ba1f5c))
* **git:** refuse every way to read outside the repository, not just the named flags ([#120](https://github.com/arkwarden-io/arkwarden-refactor/issues/120)) ([8473d74](https://github.com/arkwarden-io/arkwarden-refactor/commit/8473d743a017f5bc8c38a448f031d9789d46c20c14d47478af9d5e9743d51cc6))
* **git:** refuse flags that read files outside the repository, and run variable-file scans in parallel ([#118](https://github.com/arkwarden-io/arkwarden-refactor/issues/118)) ([7270b37](https://github.com/arkwarden-io/arkwarden-refactor/commit/7270b37dbc1beaa53cb1f5a876d9946e35e83e5786997f79821d8a511fa765c2))
* honour a pinned mode in the post-run gates and mask the minted run token ([#119](https://github.com/arkwarden-io/arkwarden-refactor/issues/119)) ([42c1658](https://github.com/arkwarden-io/arkwarden-refactor/commit/42c16585ccc873e432f0091b0203b662c5ee4e7112787eaa92a48c7c0aa6c915))
* implement unused exports check and enhance assessment logic ([4f22578](https://github.com/arkwarden-io/arkwarden-refactor/commit/4f22578ed134304f5450f8b0961f75f190b8681191c2f2119d2ac85b6820a68a))
* **learnings:** send the seed a run started from with its edit so the Cloud merges concurrent saves ([#201](https://github.com/arkwarden-io/arkwarden-refactor/issues/201)) ([40e7551](https://github.com/arkwarden-io/arkwarden-refactor/commit/40e755107a6f461a1e07c4ea1eb28c443c5bd6fefeb5a04dffc405611187e810))
* **mcp:** accept set_output's value under the output's own name ([#76](https://github.com/arkwarden-io/arkwarden-refactor/issues/76)) ([783a68c](https://github.com/arkwarden-io/arkwarden-refactor/commit/783a68c2f11b0bdb2f04eb3da724562b91872ed9b45e591c189ac382a5d6c9bd))
* **mcp:** accept the git call forms models write, still refusing flags ([#57](https://github.com/arkwarden-io/arkwarden-refactor/issues/57)) ([e95dec9](https://github.com/arkwarden-io/arkwarden-refactor/commit/e95dec9c67bc1a9c375ce105fb7b4591244ea79404d3171d1fed5f24543470cb))
* **mcp:** deny the dashboard tool to subagents, bound the serial fan-outs ([95e46a3](https://github.com/arkwarden-io/arkwarden-refactor/commit/95e46a3af520baa5288a66ff55fb2dea49ae223b15830517a0e9fcda187bcbf3))
* **mcp:** refuse every spelling git accepts for a blocked git flag ([7570f87](https://github.com/arkwarden-io/arkwarden-refactor/commit/7570f8797f4c495107ad155134d2a489daf29aea63fb4cfa6a417f9fb2269ffb))
* **mcp:** serialise check-then-write tool calls, keep per-line endings in apply, follow fork pushes and cap scan work ([#123](https://github.com/arkwarden-io/arkwarden-refactor/issues/123)) ([fe36578](https://github.com/arkwarden-io/arkwarden-refactor/commit/fe365784a60eaf9153ee651aefdedff25013774e297309bafdf8282ead666d81))
* **mcp:** split git command lines with shell quoting rules ([#72](https://github.com/arkwarden-io/arkwarden-refactor/issues/72)) ([f9a8939](https://github.com/arkwarden-io/arkwarden-refactor/commit/f9a893998508330d2a6a3132f74f0ba0f7d92677dfe7242a5d847747f4a6b388))
* **moduleFetch:** :bug: add case-insensitive host duplicate check ([77c98ca](https://github.com/arkwarden-io/arkwarden-refactor/commit/77c98cab6461accd30d964945e260f52a9e3c5de9345b112a314e87c9895ed77))
* **opencode:** seed a project .opencode directory only with new files, never through a symlink ([#204](https://github.com/arkwarden-io/arkwarden-refactor/issues/204)) ([541d629](https://github.com/arkwarden-io/arkwarden-refactor/commit/541d629b005c8f008a93f25329a910758b5ef920ab1f4ef0be141359fca406fe))
* **opencode:** start the agent without waiting for opencode to install its plugin SDK ([#202](https://github.com/arkwarden-io/arkwarden-refactor/issues/202)) ([33e686d](https://github.com/arkwarden-io/arkwarden-refactor/commit/33e686d664068e3434d453503d8ec2064d2b3b7c14281411c53ec6be5d34ecf6))
* **policy:** keep an empty list as a value in the Rego for non_empty ([#129](https://github.com/arkwarden-io/arkwarden-refactor/issues/129)) ([d2eb7fe](https://github.com/arkwarden-io/arkwarden-refactor/commit/d2eb7fe7d69d2b2c87738d5f4b30793b3f1afc83b84b55699757b9ae5399e511))
* **prep:** install Python dependencies from wheels only unless the shell is enabled ([#127](https://github.com/arkwarden-io/arkwarden-refactor/issues/127)) ([6990647](https://github.com/arkwarden-io/arkwarden-refactor/commit/69906472b93f1ce1bbb977d0d391cd4c94571d2ac7435b9c322c3d97f35afa7e))
* **prep:** keep the dependency install from running repo scripts outside the sandbox ([#110](https://github.com/arkwarden-io/arkwarden-refactor/issues/110)) ([4f92ff9](https://github.com/arkwarden-io/arkwarden-refactor/commit/4f92ff964470744be5013f50c4a1c2ddb93735d0330257488ba030790cf90399))
* re-check the PR head before approving, kill background groups under sudo, cap orphan skips and frame the fix library as data ([#117](https://github.com/arkwarden-io/arkwarden-refactor/issues/117)) ([51e527d](https://github.com/arkwarden-io/arkwarden-refactor/commit/51e527d4ea5329323dd28f87284ae21cb6082dbcd817d9f4e2826a64fd1cd31a))
* recommend the [@v0](https://github.com/v0).3 release float in the PR-gate workflow snippet ([8e956ef](https://github.com/arkwarden-io/arkwarden-refactor/commit/8e956efcea561b0bc499de1d6171d3f7fe144abdbf2875a3604e900d11b388a9))
* refactor substitution evaluation and enhance opaque module change handling ([7b787d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/7b787d7e43d3b3468d7b729e6b0a7e39904eea81e0d71e8b4023456dc55cbf04))
* refactored and enhanced various components for improved functionality and maintainability ([7de8f19](https://github.com/arkwarden-io/arkwarden-refactor/commit/7de8f19ccc15e581a10874f3f56e4cd846b3ff9a3bb5e3139ab77ecd907d4733))
* **refactor:** prove values everywhere, one PR per change, stop on inherited errors ([28c106d](https://github.com/arkwarden-io/arkwarden-refactor/commit/28c106d18b115f86b3aa8d1894ab6b5b7caf229b7d1dbcec7a9f7ec95fcbb283))
* refine mutation testing documentation and add slow test command ([441a2da](https://github.com/arkwarden-io/arkwarden-refactor/commit/441a2da41dc2955f18ea24379891992d73889cf98fddc1a3d3314c9fb2e38905))
* **release:** exempt release-please's version badge from the readme-i18n stamp ([2130711](https://github.com/arkwarden-io/arkwarden-refactor/commit/2130711d2a474de73d687913fc5463f0ff3c434b78231523ef541158bba11a07))
* rename the Cloud token prefix and extract the prompt modules ([#15](https://github.com/arkwarden-io/arkwarden-refactor/issues/15)) ([e12fd60](https://github.com/arkwarden-io/arkwarden-refactor/commit/e12fd6037b2a2c99fafd87283a7282bbfc6abf1d061b295dd1f2335e07bbc1f2))
* repair HTML-escaped markdown from the model and keep eval scans out of the cases ([c2b8b34](https://github.com/arkwarden-io/arkwarden-refactor/commit/c2b8b34a6c462781d3b3041ed392d9620d3e39ee7949649d508e5e823418e2f5))
* report a failed run's own error, classify opencode usage limits, and refuse empty review comments ([#199](https://github.com/arkwarden-io/arkwarden-refactor/issues/199)) ([1b73757](https://github.com/arkwarden-io/arkwarden-refactor/commit/1b73757a2fe5019c34d761ae90427482d27166d7359cca578eae9b8a96d1d05c))
* restrict an outsider's run, close fork-branch and upload_file paths, and fix harness timeouts and catalogue seeding ([#151](https://github.com/arkwarden-io/arkwarden-refactor/issues/151)) ([97b248a](https://github.com/arkwarden-io/arkwarden-refactor/commit/97b248aada5799089d1406ad266e644a1244f275d4e3f0c73ebe952870300ae5))
* review fixes and remaining tracker items ([#137](https://github.com/arkwarden-io/arkwarden-refactor/issues/137)) ([34dba4a](https://github.com/arkwarden-io/arkwarden-refactor/commit/34dba4a37cc7000b10a83b576fa06132a2e78fb5e8077facb625380e7b03bae6))
* **review:** count each blocking finding once in the review verdict ([#69](https://github.com/arkwarden-io/arkwarden-refactor/issues/69)) ([75deb77](https://github.com/arkwarden-io/arkwarden-refactor/commit/75deb77e9e6d2d3ef45965f55dab6fc3334fb7a295acc12d92331a06583166da))
* **review:** draw the diagram in the sandbox without blocking, and give no binding verdict from an unbound run ([#171](https://github.com/arkwarden-io/arkwarden-refactor/issues/171)) ([f36f05a](https://github.com/arkwarden-io/arkwarden-refactor/commit/f36f05ac4b35803c481b5989f5f067d73e0961f7b65cbd5d9d4312926b60313c))
* **review:** never pair a resource with one of another type as a rename ([#49](https://github.com/arkwarden-io/arkwarden-refactor/issues/49)) ([801602b](https://github.com/arkwarden-io/arkwarden-refactor/commit/801602bfcd9760e17a0dac6de881850e9df0a3386dd1c0cda825bb2e74330760))
* **review:** pair undeclared renames resource to resource ([#68](https://github.com/arkwarden-io/arkwarden-refactor/issues/68)) ([bd7642e](https://github.com/arkwarden-io/arkwarden-refactor/commit/bd7642ee74874091a797760835bc897af79f90a1ed6b2e1218046744fc68e710))
* **review:** place diagram findings on the node of their own environment and root ([#172](https://github.com/arkwarden-io/arkwarden-refactor/issues/172)) ([d891ff1](https://github.com/arkwarden-io/arkwarden-refactor/commit/d891ff14947089e83d74070775e7f405196fac365bf792a3dc591c56a30dea2b))
* **review:** post a judgement that repeats across files once ([#51](https://github.com/arkwarden-io/arkwarden-refactor/issues/51)) ([ab49775](https://github.com/arkwarden-io/arkwarden-refactor/commit/ab49775c4c7e19a11b3be9f2b5ede944dbf76935dfa7a6c01f0a9c8d6653435a))
* **review:** post no progress comment after the review is submitted ([#52](https://github.com/arkwarden-io/arkwarden-refactor/issues/52)) ([64ea530](https://github.com/arkwarden-io/arkwarden-refactor/commit/64ea53093da7f5e8e4b5a8131c74de50dc1779e1ee2ceced06545d5e2f1fa95c))
* **review:** rank, fold and gate comments past the limit without loss ([#70](https://github.com/arkwarden-io/arkwarden-refactor/issues/70)) ([0128d38](https://github.com/arkwarden-io/arkwarden-refactor/commit/0128d385f572d324876d29cc2c4c7ea5f21dfa352099160673b32fe55c4acb03))
* **sandbox:** bind the egress proxy socket onto an opened handle, and keep the plugin cache test's folders in its own temp directory ([#179](https://github.com/arkwarden-io/arkwarden-refactor/issues/179)) ([59bd846](https://github.com/arkwarden-io/arkwarden-refactor/commit/59bd846aa8bc1fd5e6cef1c1fa695888a69177bc26e7fc0e806007d4c8b6983c))
* **sandbox:** give terraform plan no GitHub host and limit init to the hosts the tree's modules and providers name ([#170](https://github.com/arkwarden-io/arkwarden-refactor/issues/170)) ([2cc558e](https://github.com/arkwarden-io/arkwarden-refactor/commit/2cc558e796d53b7da15f5865a21cb17d911fde752d6e7b1b2af8835773d7a474))
* **sandbox:** resolve the launcher programs from root-owned directories and seal the hook scripts read-only ([#152](https://github.com/arkwarden-io/arkwarden-refactor/issues/152)) ([ef7cd9b](https://github.com/arkwarden-io/arkwarden-refactor/commit/ef7cd9bf267e3d4aa3255cb2cfa4f725ddf2148dbe7eb0f5cb2de146e6f72688))
* **sandbox:** seal relative paths and give the shell its own home ([#155](https://github.com/arkwarden-io/arkwarden-refactor/issues/155)) ([1ad0719](https://github.com/arkwarden-io/arkwarden-refactor/commit/1ad07191c390135c2eda6f63a5be13295038362f3b6f75636155cffcd05800fd))
* **scanners:** run tree-reading scanners in the sandbox ([#161](https://github.com/arkwarden-io/arkwarden-refactor/issues/161)) ([f4a8419](https://github.com/arkwarden-io/arkwarden-refactor/commit/f4a8419a752e48b66a48e587ac001b433adc875f033d257f38533a497b109a40))
* **security:** deny unsafe_overrides by name family and case ([#108](https://github.com/arkwarden-io/arkwarden-refactor/issues/108)) ([fbe35ad](https://github.com/arkwarden-io/arkwarden-refactor/commit/fbe35ad74d17f26c13946a8557081a98a275360c717431b9b7b092a6b535382b))
* **security:** keep the job token and forwarded comments out of trusted paths ([#107](https://github.com/arkwarden-io/arkwarden-refactor/issues/107)) ([8501dfa](https://github.com/arkwarden-io/arkwarden-refactor/commit/8501dfaced18e3475602d2efaeb4a3d2bd24d4f258306999ffd863fe6ebc8905))
* **security:** match the Cloud's revoke contract, treating 401 and 404 as done ([#130](https://github.com/arkwarden-io/arkwarden-refactor/issues/130)) ([ae67b68](https://github.com/arkwarden-io/arkwarden-refactor/commit/ae67b68a2139f5fd370129bf00e1fc70bc8e261386499cc1ca53389cd39d5008))
* **security:** revoke the run's Cloud token when the post step runs ([#121](https://github.com/arkwarden-io/arkwarden-refactor/issues/121)) ([6b0107b](https://github.com/arkwarden-io/arkwarden-refactor/commit/6b0107bb9567450385a867e475601ce435ab396dac6942a9ab4fae18412f9cae))
* **setup:** create one temp dir per run and install each agent CLI into its own directory ([#111](https://github.com/arkwarden-io/arkwarden-refactor/issues/111)) ([1f73da5](https://github.com/arkwarden-io/arkwarden-refactor/commit/1f73da5379d09abae7343e675019af216f56fc7a0bcb0bb4f4ad3e198fd49e37))
* stop reporting scanners that never ran as clean ([#104](https://github.com/arkwarden-io/arkwarden-refactor/issues/104)) ([f373c77](https://github.com/arkwarden-io/arkwarden-refactor/commit/f373c77847ef370614cd8b666c2229d14f9c0efaf549af63c05f20385e90f76e))
* **terraform:** close three gaps that let a committed secret through ([666bad2](https://github.com/arkwarden-io/arkwarden-refactor/commit/666bad2d99b3a6060ea25d863ac569be6d1a2d9870d2c916a3cb5c2397a71c66))
* **terraform:** close three refactor-proof gaps found by mutation testing ([#48](https://github.com/arkwarden-io/arkwarden-refactor/issues/48)) ([afdcd24](https://github.com/arkwarden-io/arkwarden-refactor/commit/afdcd240243650cd68e4ce0b50cb7b985c980c93298979d545564a99f7f16120))
* **terraform:** count a fix on one resource while its rule fires on another ([#61](https://github.com/arkwarden-io/arkwarden-refactor/issues/61)) ([e9a57aa](https://github.com/arkwarden-io/arkwarden-refactor/commit/e9a57aaa5f20c5c35073d2caf3d323fe14396a57ebc3253343be58ef79171a0f))
* **terraform:** count a validate with no report and a failed variable-file run as gaps ([#113](https://github.com/arkwarden-io/arkwarden-refactor/issues/113)) ([a673ec9](https://github.com/arkwarden-io/arkwarden-refactor/commit/a673ec918c91ad21360e6484c134ccd123e8936835e0b0fa7e01c2b93a298362))
* **terraform:** drop betterleaks matches that only name a secret store ([#75](https://github.com/arkwarden-io/arkwarden-refactor/issues/75)) ([39c40d6](https://github.com/arkwarden-io/arkwarden-refactor/commit/39c40d67e42c883e44d56a27badc82ab4da464daac508d9caeaaf37a9e9cbd91))
* **terraform:** keep a finding's site from the scan that reported it ([#67](https://github.com/arkwarden-io/arkwarden-refactor/issues/67)) ([dbd794c](https://github.com/arkwarden-io/arkwarden-refactor/commit/dbd794c21721cf0614581dd10e1c27a173b54b1f2a96a2c707f66db8a9e89007))
* **terraform:** keep an open remediation PR's branch across renames ([#66](https://github.com/arkwarden-io/arkwarden-refactor/issues/66)) ([d0d2a1a](https://github.com/arkwarden-io/arkwarden-refactor/commit/d0d2a1a6dbc91c66e515be237ceb4637877058685b2e5f98139c99b1e036c7c7))
* **terraform:** name a remediation branch for the base its PR targets ([#56](https://github.com/arkwarden-io/arkwarden-refactor/issues/56)) ([5e6438c](https://github.com/arkwarden-io/arkwarden-refactor/commit/5e6438c9f8d7038002b9b6bbe4d6928d7acf3930e1e2b4383501c8e3f2b7f9e3))
* **terraform:** require a relevel move's key on the repeating level ([#63](https://github.com/arkwarden-io/arkwarden-refactor/issues/63)) ([fbe3369](https://github.com/arkwarden-io/arkwarden-refactor/commit/fbe33698f0ff531314e033e111f984fdf48bc11aaf5ba1d0508ecf0d83579ff2))
* **terraform:** run engine Terraform in the shell sandbox ([#157](https://github.com/arkwarden-io/arkwarden-refactor/issues/157)) ([280f9dd](https://github.com/arkwarden-io/arkwarden-refactor/commit/280f9dd22a290952e1a925ac2cfac0cee234e864c1554456ba48a42b04d848df))
* **terraform:** scope report_only to a library's own code, not its roots ([#64](https://github.com/arkwarden-io/arkwarden-refactor/issues/64)) ([16d5740](https://github.com/arkwarden-io/arkwarden-refactor/commit/16d5740a844250937aef2cd940ee7c182e78b40113f0261f53fe4af7c9f8e8b3))
* **terraform:** tighten hardcoded-secret-argument on both error sides ([#65](https://github.com/arkwarden-io/arkwarden-refactor/issues/65)) ([e7df36b](https://github.com/arkwarden-io/arkwarden-refactor/commit/e7df36b28721ebf0d3df8cbbad3f928c2962beced95ef7d4eb89b914cef87f8d))
* **tsconfig:** :bug: enable noImplicitOverride ([0fe94ce](https://github.com/arkwarden-io/arkwarden-refactor/commit/0fe94cefca2d6b8853c757820bbd8e9f118787c8a06f9b18e3e2d703370ea8c5))
* update comments in report-wire.json for clarity and consistency ([884ea3e](https://github.com/arkwarden-io/arkwarden-refactor/commit/884ea3e3a11dbfb32252258034f17b4e3d5888bb54ea258dcc9468d05fdcf664))
* update GitHub repository references from infraweaver/test-repo to infraweaver-io/test-repo in various test files ([41245c4](https://github.com/arkwarden-io/arkwarden-refactor/commit/41245c49168821d276fbbf07d1ca6de2b4d1bd8659f80a5562a498f350a0875b))
* update model references to latest versions in tests and documentation ([bc976c4](https://github.com/arkwarden-io/arkwarden-refactor/commit/bc976c45765a1de0860db2e51eb092f70030fbfff14da80d91303952a27a4d00))
* update security tests to require a valid fixture PAT for testing ([41245c4](https://github.com/arkwarden-io/arkwarden-refactor/commit/41245c49168821d276fbbf07d1ca6de2b4d1bd8659f80a5562a498f350a0875b))
* update unused exports count and improve error detection ([d3a2639](https://github.com/arkwarden-io/arkwarden-refactor/commit/d3a2639178a42fda630e6c948db7098cc8717cab7698e5f71babf5681634992f))


### Performance

* add benchmarking for native scan and optimize line mapping ([38a31d3](https://github.com/arkwarden-io/arkwarden-refactor/commit/38a31d346cba7224a38ff3006f066c2dbe3b7c5f6945624224fc23f459df6b0e))
* cache the agent CLIs' platform tarballs between runs and skip the OpenCode install when no model runs ([#128](https://github.com/arkwarden-io/arkwarden-refactor/issues/128)) ([4c8da9a](https://github.com/arkwarden-io/arkwarden-refactor/commit/4c8da9a100388dae7b1daa7ce7c390b550a0fc92d46d3d355dd511220af84fb3))
* **git:** run long git calls asynchronously ([#143](https://github.com/arkwarden-io/arkwarden-refactor/issues/143)) ([c33ab62](https://github.com/arkwarden-io/arkwarden-refactor/commit/c33ab62e995738831e4503959733498b27f709929a04e895d2c826ce40749aed))
* **terraform:** page the scan result, render the plan text from the saved plan and keep only clean scans in the cache ([#112](https://github.com/arkwarden-io/arkwarden-refactor/issues/112)) ([832b9fa](https://github.com/arkwarden-io/arkwarden-refactor/commit/832b9fa403978cb99c0e3815330c5efd2e51f966787c4292822519c738f2c692))


### Refactoring

* **action:** :recycle: remove the prompt input ([815bceb](https://github.com/arkwarden-io/arkwarden-refactor/commit/815bceb37cec4452e774fde1375542ad1a2fb718b352cd8fb212b35fa5e1aa10))
* **agents:** share quota, tool-call and stderr handling between the Claude and OpenCode harnesses ([#145](https://github.com/arkwarden-io/arkwarden-refactor/issues/145)) ([5ff0ba6](https://github.com/arkwarden-io/arkwarden-refactor/commit/5ff0ba62c94765b235b8a319715823272422891e63b5a3285d82caea05ee0e0d))
* change exported constants to local constants in various files ([a128459](https://github.com/arkwarden-io/arkwarden-refactor/commit/a1284599687c8fa9969bb9a557552fb911c37feb9e090161f52cf582abf2062b))
* clean up dependabot configuration by removing unused ignore section ([d03ebdb](https://github.com/arkwarden-io/arkwarden-refactor/commit/d03ebdbbb470230278052a702995ee6b4051390705db92c52d09bee2cafa734f))
* **config:** read environment through one typed module ([#142](https://github.com/arkwarden-io/arkwarden-refactor/issues/142)) ([74a601e](https://github.com/arkwarden-io/arkwarden-refactor/commit/74a601e6c4bdb72a87db674b9ff71b0715a5b7371d433f8a7d401ed8e1e2de89))
* **core:** :recycle: centralise product branding ([fcee653](https://github.com/arkwarden-io/arkwarden-refactor/commit/fcee653a57a410c2592a2014482185e5b1d928faddf01e707ef11421fa35d26b))
* **core:** :recycle: restructure code and default to Claude 5 Fable ([52f4143](https://github.com/arkwarden-io/arkwarden-refactor/commit/52f414330fcfc479dbac7ff7c42da9fb7c04a4dd38bffdea116ad13cdee01475))
* **core:** :recycle: wire capabilities through tool and mode ([8c36868](https://github.com/arkwarden-io/arkwarden-refactor/commit/8c36868355e3108408ab4f405d371fa42ccd177de7ca40182f0157dd5e353aed))
* **docs:** :recycle: drop section numbers from comments and docs ([f8e309e](https://github.com/arkwarden-io/arkwarden-refactor/commit/f8e309ebb4770c7dedd165c56b8ecb266eb81145091f4ce899abf60b82a27206))
* enhance PR handling and security measures ([8409ca3](https://github.com/arkwarden-io/arkwarden-refactor/commit/8409ca36de0b0f3b3d8f763b4abb60b95d156e230edf95f365f6e537885665a0))
* **env:** :recycle: centralize environment variable handling ([940aaad](https://github.com/arkwarden-io/arkwarden-refactor/commit/940aaad50269c9c849443c3e799a60088649a251600a3108715386a93ae48535))
* extract shared utilities into @infraweaver-io/* packages ([51a1001](https://github.com/arkwarden-io/arkwarden-refactor/commit/51a1001f057e822053d9ad5224187175e07b5b57a68c217eaed46153c89b0823))
* **geminiSanitizer:** :recycle: thread the schema type through ([b83cca3](https://github.com/arkwarden-io/arkwarden-refactor/commit/b83cca31dee9717d19a723f972e1ec28709fa6aef803bb54d19fdb587cd8335b))
* **mcp:** :recycle: update ToolContext to specific GitHub contexts ([089052f](https://github.com/arkwarden-io/arkwarden-refactor/commit/089052ff2a1a7d0bfcb080a0ffddf2e9ca096d71c2e30a9cb6264085cf1c135b))
* **mcp:** :recycle: use TerramendTool in the type definitions ([7db1d56](https://github.com/arkwarden-io/arkwarden-refactor/commit/7db1d56f982bd019b6b61a3847f4845697d8df73f2c92578628a47561bdc628e))
* **mcp:** split guardrails into four modules and build the comment footer in one helper ([#148](https://github.com/arkwarden-io/arkwarden-refactor/issues/148)) ([444f3e3](https://github.com/arkwarden-io/arkwarden-refactor/commit/444f3e3142f9308d1fa6a84964bf9455ed47492796bb97bcac9865c3dd288fc8))
* migrate from semver to verkits' versioning utilities ([f998d23](https://github.com/arkwarden-io/arkwarden-refactor/commit/f998d23bf5d6b99a14961c9751c4fa60e0242feff7d6886ce3bec0c725e30503))
* **prep:** :recycle: restore modified tracked files in prep ([cdab69a](https://github.com/arkwarden-io/arkwarden-refactor/commit/cdab69a70402e96a1cdcada4526d3c7d3c8557b587f5fd717f7e022312ec7a17))
* **proxy:** :recycle: streamline model and env resolution ([7a0c03f](https://github.com/arkwarden-io/arkwarden-refactor/commit/7a0c03ffce4c38c805b05b2f70ddf06c9f6fbb173549d711ede88191d6a3c387))
* refactor and clean up code across multiple files ([4e230c2](https://github.com/arkwarden-io/arkwarden-refactor/commit/4e230c2f50c54c86fa1531d2df72b102f3f25c8989e69e645ef75c01b4f77f08))
* remove unused documentation checks from workflows ([1752282](https://github.com/arkwarden-io/arkwarden-refactor/commit/17522823751f1ae7f96aedcd340fce14711106e6eded16b979c901322369ed7a))
* rename fix-memory references to fix-library for consistency ([98c2e6f](https://github.com/arkwarden-io/arkwarden-refactor/commit/98c2e6f5a1a4451ff7c180bd3263e1840a36ff3944a8210ab17a80a67be38dd4))
* rename instances of 'inframend' to 'infraweaver' across all files ([#3](https://github.com/arkwarden-io/arkwarden-refactor/issues/3)) ([cb597e4](https://github.com/arkwarden-io/arkwarden-refactor/commit/cb597e442513e8701218368797cbf1eacfab3003ae20f13b5156d919e69ce2a9))
* rename TERRAMEND to INFRAMEND across test files and related scripts ([#2](https://github.com/arkwarden-io/arkwarden-refactor/issues/2)) ([804d0df](https://github.com/arkwarden-io/arkwarden-refactor/commit/804d0df0ecfa894fb8aba18b603b74eff05a28eb35cbb038ed0cc84ce0bc0cbc))
* replace deprecated capWire function with import from report-contract ([e632c71](https://github.com/arkwarden-io/arkwarden-refactor/commit/e632c71a224ac2b4dbd3a4ed47916c0cbab93113b8e557e4e81e325d79a5e0c4))
* **report:** :recycle: improve remediation hint handling ([687ba1d](https://github.com/arkwarden-io/arkwarden-refactor/commit/687ba1d21fe070196f6308eccce8c4246b1da7dbb23a5ab2e3dfbd9a59b748e7))
* standardize error handling across MCP modules using errorMessage utility ([742023c](https://github.com/arkwarden-io/arkwarden-refactor/commit/742023c18cd9342a5b119372ec49af263b1fa0f7da2e20b33e1b90952e4f1a90))
* take usage pricing from the server ([#3](https://github.com/arkwarden-io/arkwarden-refactor/issues/3)) ([3a88733](https://github.com/arkwarden-io/arkwarden-refactor/commit/3a887337514ac3f21d4c6f8f85d80694ea921ebce762a2431a74627cacb74d3e))
* **terraform:** :recycle: hold concerns in a scan session ([e319a44](https://github.com/arkwarden-io/arkwarden-refactor/commit/e319a44697ba314d3dccde3a11b141296ffea341b0ae53514f7be69a99b818a6))
* **terraform:** tighten scan evidence, session handling and generated docs ([d3151ed](https://github.com/arkwarden-io/arkwarden-refactor/commit/d3151ed75005d319b705379503d0cb0e239ffc37bff757c5b640e80716fac72a))
* **tests:** :recycle: tighten TypeScript strictness ([f759541](https://github.com/arkwarden-io/arkwarden-refactor/commit/f759541561b0cc63bc288455da2737c4bad54eb710e426c31a8f4e90618480af))
* update CLA Assistant workflow to skip bot PRs and enhance comments ([defb059](https://github.com/arkwarden-io/arkwarden-refactor/commit/defb059fd3229bfa6b2089337f509853c1b3eb59f8d7514a8530802260f97e3c))
* update CODEOWNERS and fix references to nativeFsDenies in agent files ([1614c98](https://github.com/arkwarden-io/arkwarden-refactor/commit/1614c983fa0a131e0481c5fd787a609341eb90461be3669f2e0628346f02977a))
* update version checks in workflows to avoid race conditions and improve error reporting ([455a662](https://github.com/arkwarden-io/arkwarden-refactor/commit/455a662d71c915c4b099f28ce10aab0e34e506b1aeb431fba4a1fe9eb3b9911f))
* updated the folder structure for the src/utils folder to make it easier to maintain ([936189b](https://github.com/arkwarden-io/arkwarden-refactor/commit/936189b55973d20807731d55ab8673d2771fe4bab8794bb27e1a7c98432dc9a8))
* updated the main.ts file and split the functionality into separate concerns ([98f5779](https://github.com/arkwarden-io/arkwarden-refactor/commit/98f5779de7513c541c9c2a3f605c5d905168425fcbbecb989604990532eb2f99))


### Documentation

* **action.yml:** :memo: clarify the mode descriptions ([d52e101](https://github.com/arkwarden-io/arkwarden-refactor/commit/d52e10195cf2907a219fce712acb546639b5f2077738e510c09ebab3162823d7))
* **action:** describe the diagram input's output as a graph of the changed resources ([#191](https://github.com/arkwarden-io/arkwarden-refactor/issues/191)) ([5a751d4](https://github.com/arkwarden-io/arkwarden-refactor/commit/5a751d457509b5041c7c244bac9f085e1cc665163524b4aedeae31d9c477aa9b))
* add release process documentation and required secrets ([86a882c](https://github.com/arkwarden-io/arkwarden-refactor/commit/86a882ccab60e48fc15a75ddfa2c2fce15b68f8192f9c531e0a48fcd29954980))
* call the open-source part the Infraweaver Action ([#175](https://github.com/arkwarden-io/arkwarden-refactor/issues/175)) ([fcef965](https://github.com/arkwarden-io/arkwarden-refactor/commit/fcef9654e4beb6d23773856ef04dec64a794e48327df30124aeacd04a36c1785))
* **guides:** :memo: refresh guides, examples and CI workflows ([cfe0a61](https://github.com/arkwarden-io/arkwarden-refactor/commit/cfe0a614ce172466ca3ac6d9603d158bd4d8e93b27d3b907fed9daf5d6217e00))
* offer a commercial licence and use a neutral module-fetch example ([#174](https://github.com/arkwarden-io/arkwarden-refactor/issues/174)) ([0f92830](https://github.com/arkwarden-io/arkwarden-refactor/commit/0f9283008b69e529e202dd5c17fbf7c8308ae7bd98c25533a0f6a7c9981b40de))
* pin consumers to [@v0](https://github.com/v0).3 and document the versioning contract ([a5e3c76](https://github.com/arkwarden-io/arkwarden-refactor/commit/a5e3c76ebde3268d7952889f5398524a45dc28e2b9e427998458007df961d40f))
* **readme:** :memo: document the local and cloud MCP servers ([f67e03c](https://github.com/arkwarden-io/arkwarden-refactor/commit/f67e03c830d365ba0a011fcdeb710535af13c839368fe823e045775a8a66a841))
* **security-tests:** :memo: clarify sandbox-isolation test comments ([2dda7a9](https://github.com/arkwarden-io/arkwarden-refactor/commit/2dda7a960ef62576d840ccbd07199817954769ad9db170e77bf2e38fcdf4af0f))
* stop caching a Terraform provider directory the sandbox never reads ([#168](https://github.com/arkwarden-io/arkwarden-refactor/issues/168)) ([a58fedf](https://github.com/arkwarden-io/arkwarden-refactor/commit/a58fedf36dc595dbdb349d8dcb10631671ca05876c451ffe2eda2adf43259af1))
* update comments to reflect correct API-key source in env.ts ([159dc22](https://github.com/arkwarden-io/arkwarden-refactor/commit/159dc223a65ad43465a7f9b275ab5366f20d8c218dfc6e3dea7731a8c50afcc6))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.292 to 2.1.323 ([#115](https://github.com/arkwarden-io/arkwarden-refactor/issues/115)) ([68f3a1e](https://github.com/arkwarden-io/arkwarden-refactor/commit/68f3a1e4fa260ffbdf2535966e3d0172a1c257354f70bc421f6bcecfd753e76a))
* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.323 to 2.1.325 ([#166](https://github.com/arkwarden-io/arkwarden-refactor/issues/166)) ([6157673](https://github.com/arkwarden-io/arkwarden-refactor/commit/6157673c443ba9fd9d27d2b90e28b63a77f896fab3f37b24eb86197caad2cec8))
* **deps-dev:** bump arktype from 2.2.7 to 2.2.9 ([#91](https://github.com/arkwarden-io/arkwarden-refactor/issues/91)) ([6e65461](https://github.com/arkwarden-io/arkwarden-refactor/commit/6e65461032150d91cf199d26f64032a319b6c4d92fbc2d180db226388d42f359))
* **deps-dev:** bump opencode-ai from 1.18.35 to 1.19.5 ([#101](https://github.com/arkwarden-io/arkwarden-refactor/issues/101)) ([cb3e67c](https://github.com/arkwarden-io/arkwarden-refactor/commit/cb3e67cca9eeb1192cddafb8bd6264173e9ee2cf51275fd93eff21f3004266f1))
* **deps-dev:** bump the npm-minor-patch group across 1 directory with 16 updates ([#116](https://github.com/arkwarden-io/arkwarden-refactor/issues/116)) ([21769ee](https://github.com/arkwarden-io/arkwarden-refactor/commit/21769eea3340d5dfede6285efa0e89c11f86645b3be6f70b80ec85ba84de7ed2))
* **deps-dev:** bump the npm-minor-patch group with 3 updates ([#164](https://github.com/arkwarden-io/arkwarden-refactor/issues/164)) ([e671e71](https://github.com/arkwarden-io/arkwarden-refactor/commit/e671e713a4c6f06af67e5adc033160c11e8f8cbdd130cfa2f700d0ef5b03e60d))
* **deps-dev:** pin @types/node to the Node 24 line the action runs on ([#144](https://github.com/arkwarden-io/arkwarden-refactor/issues/144)) ([b2f6199](https://github.com/arkwarden-io/arkwarden-refactor/commit/b2f6199fd42ca6ab9a9d0c04d2cb13cab09762ad62b6a47d0f33c3c465ef742b))
* **deps:** :wrench: replace Renovate with Dependabot ([ac080ee](https://github.com/arkwarden-io/arkwarden-refactor/commit/ac080ee940cee7d592fe5ad695ab2e4e83a9866a96f5d8bbaade980289e270ad))
* **deps:** bump @infraweaver-io/models to 0.1.7 ([#74](https://github.com/arkwarden-io/arkwarden-refactor/issues/74)) ([01a07d7](https://github.com/arkwarden-io/arkwarden-refactor/commit/01a07d7f9c2aee89b0883ca516d5394a961f2c7214fdb7185242078ba6c6ec25))
* **deps:** bump opencode-ai, arktype, claude-code, vitest, fastmcp, knip and workflow actions ([#198](https://github.com/arkwarden-io/arkwarden-refactor/issues/198)) ([f2e3b1b](https://github.com/arkwarden-io/arkwarden-refactor/commit/f2e3b1bf1e7717963bc2aa27162a8f7603938c08dfe1af0557b91844ca5361c7))
* **deps:** bump the [@infraweaver-io](https://github.com/infraweaver-io) packages to their 0.2.1 and 2.0.1 releases and use the contract's own gate verdicts and Import outcomes ([#203](https://github.com/arkwarden-io/arkwarden-refactor/issues/203)) ([9e67fae](https://github.com/arkwarden-io/arkwarden-refactor/commit/9e67fae96b7b03b29fc1214ffcb807010751ec40c1531fe329745bc6fd92caa9))
* **deps:** bump ubuntu from 24.04 to 26.04 ([#167](https://github.com/arkwarden-io/arkwarden-refactor/issues/167)) ([be0e3c1](https://github.com/arkwarden-io/arkwarden-refactor/commit/be0e3c16cae543af728aadbf065c65c27d56e0afc3bbe7a29762de4249562a93))
* **docker:** :package: pin third-party actions and images to SHAs ([6bc9c78](https://github.com/arkwarden-io/arkwarden-refactor/commit/6bc9c785e5eb6470b67c0518ffd0aaa21d5763169a1f60906c6f3c26dff2858c))
* **review:** draw diagrams with Terragram CLI 0.2.0 and pass the graph's roots to it ([#173](https://github.com/arkwarden-io/arkwarden-refactor/issues/173)) ([f0749ff](https://github.com/arkwarden-io/arkwarden-refactor/commit/f0749ff0138797832ba107d001854349f2ef5f1e199d4dcd91e00aee0998f457))
* **workspace:** :wrench: add pnpm workspace config ([74d77e5](https://github.com/arkwarden-io/arkwarden-refactor/commit/74d77e566338939777c9ac5119ed5c7a594c11f972080b9777d509956fe71184))


### Chores

* rename Infraweaver to ArkWarden Refactor across code, config and wire identifiers ([#210](https://github.com/arkwarden-io/arkwarden-refactor/issues/210)) ([ad90bef](https://github.com/arkwarden-io/arkwarden-refactor/commit/ad90bef081cae2c2a489271d7ddee6e40e2dbd349507e8bbcf91a75a45d5a56a))

## Changelog
