# Changelog

## [0.4.0](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.14...v0.4.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* **terraform:** run engine Terraform in the shell sandbox ([#157](https://github.com/infraweaver-io/infraweaver-action/issues/157))
* the disabled stop hook and its settings are removed.

### Features

* **agents:** cap model calls with max_llm_calls and run both harnesses on one hook lifecycle ([#150](https://github.com/infraweaver-io/infraweaver-action/issues/150)) ([fd0ac57](https://github.com/infraweaver-io/infraweaver-action/commit/fd0ac57fa1fe7ddbf104f75f4f06976c900c4381))
* **cloud:** report the findings gate on runs without a pull request, with inconclusive when it could not decide ([#178](https://github.com/infraweaver-io/infraweaver-action/issues/178)) ([80049b1](https://github.com/infraweaver-io/infraweaver-action/commit/80049b1ca7f3e3071677f2415787c8019533dd5c))
* **cspm:** add Prowler check to static rule crosswalks for Azure and Google Cloud ([#184](https://github.com/infraweaver-io/infraweaver-action/issues/184)) ([bb0aed5](https://github.com/infraweaver-io/infraweaver-action/commit/bb0aed5e5b0ac8b8ffc33c2065bb03e3621a406e))
* **cspm:** give each mapped cloud finding a fix target and a proof, with a Prowler check to static rule crosswalk for AWS ([#182](https://github.com/infraweaver-io/infraweaver-action/issues/182)) ([f0255bb](https://github.com/infraweaver-io/infraweaver-action/commit/f0255bb8a5dbcac7dafa9cbf7d72364ce0aa57c0))
* **cspm:** join scanner findings to Import's OCSF inventory to name the Terraform address and file ([#180](https://github.com/infraweaver-io/infraweaver-action/issues/180)) ([0e2e496](https://github.com/infraweaver-io/infraweaver-action/commit/0e2e496094846600545145b95bab42d5e3b54f48))
* **cspm:** read Checkov's own report of skipped checks so a skip is never taken for a cleared cloud finding fix ([#185](https://github.com/infraweaver-io/infraweaver-action/issues/185)) ([a37da92](https://github.com/infraweaver-io/infraweaver-action/commit/a37da92e887b3d114dc98d1f786ff5c285751569))
* **cspm:** report each cloud finding's Prowler uid, passing checks and whether Import can take its resource on ([#186](https://github.com/infraweaver-io/infraweaver-action/issues/186)) ([a97821b](https://github.com/infraweaver-io/infraweaver-action/commit/a97821b0c1c0db581bde9876303fd2c3d3aeac7f))
* **docs:** keep the web app's Action pin on the latest release commit ([#189](https://github.com/infraweaver-io/infraweaver-action/issues/189)) ([37dca95](https://github.com/infraweaver-io/infraweaver-action/commit/37dca95ba9b279a515bfa977f5506b63c5332926))
* **evidence:** sign the run's evidence as a Sigstore message-signature bundle and upload it to the Cloud ([#190](https://github.com/infraweaver-io/infraweaver-action/issues/190)) ([005b56f](https://github.com/infraweaver-io/infraweaver-action/commit/005b56f2af37f60d8159e9741ab95cc72ef01056))
* **gate:** add block_on_inconclusive to fail the step when a gate could not reach a verdict ([#177](https://github.com/infraweaver-io/infraweaver-action/issues/177)) ([295deb9](https://github.com/infraweaver-io/infraweaver-action/commit/295deb93f8c190f6b2a14a4eeb711ee37272e491))
* redeem a run token claim instead of taking the run token as a job output ([#135](https://github.com/infraweaver-io/infraweaver-action/issues/135)) ([c33c79f](https://github.com/infraweaver-io/infraweaver-action/commit/c33c79fdfea8b4b190a8a4a44b8d7c244490c46a))
* **review:** add an opt-in diagram of the changed resources, with findings marked by severity ([#163](https://github.com/infraweaver-io/infraweaver-action/issues/163)) ([631a4f1](https://github.com/infraweaver-io/infraweaver-action/commit/631a4f15592de3e73ee10820d7b5f69bdd6ac390))
* **review:** bring back pr_approve, bound to the reviewed PR ([#160](https://github.com/infraweaver-io/infraweaver-action/issues/160)) ([5768184](https://github.com/infraweaver-io/infraweaver-action/commit/5768184b803dde8cc4f1567b36662ad605abd81b))
* **security:** refuse the agent's web fetch to hosts off an allow-list ([#124](https://github.com/infraweaver-io/infraweaver-action/issues/124)) ([e1921fe](https://github.com/infraweaver-io/infraweaver-action/commit/e1921fe82e959a47af970dbda474c05bcf5d859d))
* **security:** run the agent job without id-token, with the run token minted by a separate identity job ([#131](https://github.com/infraweaver-io/infraweaver-action/issues/131)) ([fbd1e38](https://github.com/infraweaver-io/infraweaver-action/commit/fbd1e38b06ad86d334031b612dbbe776aa2400a8))


### Bug Fixes

* **agents:** abort the server turn before a salvage or retry, refuse an oversize prompt and stop blocking on spawns and event dumps ([#122](https://github.com/infraweaver-io/infraweaver-action/issues/122)) ([f9393de](https://github.com/infraweaver-io/infraweaver-action/commit/f9393deaf1d4211c32196fb8275f848a1c2c94f1))
* **agents:** count the managed route's billed cost against max_run_cost_usd ([#133](https://github.com/infraweaver-io/infraweaver-action/issues/133)) ([bbbbad8](https://github.com/infraweaver-io/infraweaver-action/commit/bbbbad80a66e816acd44612781a3f258f962ebc9))
* **agents:** keep tool quirks out of learnings and wait for background subagents at stop ([#200](https://github.com/infraweaver-io/infraweaver-action/issues/200)) ([0619983](https://github.com/infraweaver-io/infraweaver-action/commit/06199832a2337c0d6bbb7d4ec196f883f1694bf6))
* **agents:** mint the managed-model proxy token again before it lapses or after a 401 ([#132](https://github.com/infraweaver-io/infraweaver-action/issues/132)) ([dcf87c9](https://github.com/infraweaver-io/infraweaver-action/commit/dcf87c96ea505f594abe72e23c46f0c93e6cbbd0))
* bound GitHub requests, refuse unreadable limits and keep opencode subagents read-only ([#109](https://github.com/infraweaver-io/infraweaver-action/issues/109)) ([931e4a2](https://github.com/infraweaver-io/infraweaver-action/commit/931e4a27c25130ed47421a183b793eec56ebddee))
* carry over the 7 October audit fixes ([#105](https://github.com/infraweaver-io/infraweaver-action/issues/105)) ([37efe7a](https://github.com/infraweaver-io/infraweaver-action/commit/37efe7a8f14773ecee51f88b6f7e4b8e70611d9e))
* close the sandbox-escape chain (fork Terraform, shell sudo, run-context, native reads) ([#103](https://github.com/infraweaver-io/infraweaver-action/issues/103)) ([6994ab5](https://github.com/infraweaver-io/infraweaver-action/commit/6994ab5cf9efbf0505113a8b76ee58996d47a845))
* **cloud:** check the run-context response shape, read push-gate files by object id in one git batch and keep the i18n strings in one table ([#139](https://github.com/infraweaver-io/infraweaver-action/issues/139)) ([031ab06](https://github.com/infraweaver-io/infraweaver-action/commit/031ab06271db0366a71618556b59ba0101f39595))
* **cloud:** prove the run with the job's OIDC token when redeeming a run-token claim ([#162](https://github.com/infraweaver-io/infraweaver-action/issues/162)) ([fb43853](https://github.com/infraweaver-io/infraweaver-action/commit/fb438536c933f48b161bee0ae46393c9f252ffd4))
* **cloud:** redeem a run token claim without sending the GitHub job token ([#154](https://github.com/infraweaver-io/infraweaver-action/issues/154)) ([30e0f88](https://github.com/infraweaver-io/infraweaver-action/commit/30e0f8826deb409450c9edc8c5e8623449433dc6))
* **cloud:** warn when run context is refused for a missing scope ([#159](https://github.com/infraweaver-io/infraweaver-action/issues/159)) ([7850673](https://github.com/infraweaver-io/infraweaver-action/commit/7850673e444724bc93be2b50095566f7219d4985))
* **copy:** name the Action instead of the engine in text users read ([#176](https://github.com/infraweaver-io/infraweaver-action/issues/176)) ([ee0791e](https://github.com/infraweaver-io/infraweaver-action/commit/ee0791e39508286b3e10e2d674f2f7d49239f5e3))
* **cspm:** bound and disambiguate untrusted cloud-finding inputs, and never read an unreadable skip file as no skip ([#188](https://github.com/infraweaver-io/infraweaver-action/issues/188)) ([a43b562](https://github.com/infraweaver-io/infraweaver-action/commit/a43b56282bd9d5f5d8968ac48d60303ec3a30f48))
* **cspm:** never read a deleted resource, a moved rule or a skipped rule as a cleared cloud finding fix ([#183](https://github.com/infraweaver-io/infraweaver-action/issues/183)) ([d337d82](https://github.com/infraweaver-io/infraweaver-action/commit/d337d824bc85545fa8cacbcb1eadd3821810bb42))
* **cspm:** refuse a findings feed that is not a regular file and show workspace-relative paths ([#181](https://github.com/infraweaver-io/infraweaver-action/issues/181)) ([e31a8a2](https://github.com/infraweaver-io/infraweaver-action/commit/e31a8a28a67b42411ffb32b2c32f25adbda39265))
* **docker:** forward an allow-list of host variables to the container and stop reading the parent directory's env file ([#149](https://github.com/infraweaver-io/infraweaver-action/issues/149)) ([89b01c2](https://github.com/infraweaver-io/infraweaver-action/commit/89b01c222a3a70d4a67de2b871076c151c46462d))
* **examples:** fail the required review check when review did not run ([#158](https://github.com/infraweaver-io/infraweaver-action/issues/158)) ([959b145](https://github.com/infraweaver-io/infraweaver-action/commit/959b145aa51aa4e1d34dd9719f643cec5800c37f))
* forbid network-set prApproveEnabled, correct the shell default docs and stop fetching the skipped baseline package ([#153](https://github.com/infraweaver-io/infraweaver-action/issues/153)) ([f6156b9](https://github.com/infraweaver-io/infraweaver-action/commit/f6156b9da9c76322e4a92ff59618c5aa18bc4e13))
* **gate:** treat a crashed gate as inconclusive and reject an unreadable block_on_inconclusive ([#187](https://github.com/infraweaver-io/infraweaver-action/issues/187)) ([e3f06fe](https://github.com/infraweaver-io/infraweaver-action/commit/e3f06fec636798b1187f819707fbe6acd1d6db1b))
* **git:** push full refspecs, pin the run-start commit and read git without user config ([#106](https://github.com/infraweaver-io/infraweaver-action/issues/106)) ([842561f](https://github.com/infraweaver-io/infraweaver-action/commit/842561ff20325531ca24c456d86e855a3e4cce25))
* **git:** refuse every way to read outside the repository, not just the named flags ([#120](https://github.com/infraweaver-io/infraweaver-action/issues/120)) ([94a0144](https://github.com/infraweaver-io/infraweaver-action/commit/94a014439f972079d3c8735e80ee36ada9ba9898))
* **git:** refuse flags that read files outside the repository, and run variable-file scans in parallel ([#118](https://github.com/infraweaver-io/infraweaver-action/issues/118)) ([358c3a8](https://github.com/infraweaver-io/infraweaver-action/commit/358c3a88d0515d5f5f0b8a64988f2c137ccb24fb))
* honour a pinned mode in the post-run gates and mask the minted run token ([#119](https://github.com/infraweaver-io/infraweaver-action/issues/119)) ([d11e964](https://github.com/infraweaver-io/infraweaver-action/commit/d11e9643a0f7df9992b169d4596114a35595346e))
* **learnings:** send the seed a run started from with its edit so the Cloud merges concurrent saves ([#201](https://github.com/infraweaver-io/infraweaver-action/issues/201)) ([0e53bdb](https://github.com/infraweaver-io/infraweaver-action/commit/0e53bdb590ec5e563fe8420bfaf86865dc93cdce))
* **mcp:** refuse every spelling git accepts for a blocked git flag ([06c47b4](https://github.com/infraweaver-io/infraweaver-action/commit/06c47b4c0bf43b009c1342e14d239b997d0a27c0))
* **mcp:** serialise check-then-write tool calls, keep per-line endings in apply, follow fork pushes and cap scan work ([#123](https://github.com/infraweaver-io/infraweaver-action/issues/123)) ([eb3c7fd](https://github.com/infraweaver-io/infraweaver-action/commit/eb3c7fde0f242cab81a7d30c3446a5f4b7586cae))
* **opencode:** start the agent without waiting for opencode to install its plugin SDK ([#202](https://github.com/infraweaver-io/infraweaver-action/issues/202)) ([a46264e](https://github.com/infraweaver-io/infraweaver-action/commit/a46264e0967a8922f8c1746e0292745d57c158ac))
* **policy:** keep an empty list as a value in the Rego for non_empty ([#129](https://github.com/infraweaver-io/infraweaver-action/issues/129)) ([43c50dc](https://github.com/infraweaver-io/infraweaver-action/commit/43c50dc762c0858d1b17dba06e148298c9e9aa62))
* **prep:** install Python dependencies from wheels only unless the shell is enabled ([#127](https://github.com/infraweaver-io/infraweaver-action/issues/127)) ([fdbfd69](https://github.com/infraweaver-io/infraweaver-action/commit/fdbfd69c061509a9edf50d9263f1ac9bc6d5f66c))
* **prep:** keep the dependency install from running repo scripts outside the sandbox ([#110](https://github.com/infraweaver-io/infraweaver-action/issues/110)) ([5a2fa6a](https://github.com/infraweaver-io/infraweaver-action/commit/5a2fa6a07b00f3be4dda1b883dea2850fd1b2340))
* re-check the PR head before approving, kill background groups under sudo, cap orphan skips and frame the fix library as data ([#117](https://github.com/infraweaver-io/infraweaver-action/issues/117)) ([83d12cc](https://github.com/infraweaver-io/infraweaver-action/commit/83d12ccbf6ee9ac520dfd4fb592add796dd1b6e2))
* report a failed run's own error, classify opencode usage limits, and refuse empty review comments ([#199](https://github.com/infraweaver-io/infraweaver-action/issues/199)) ([3503d07](https://github.com/infraweaver-io/infraweaver-action/commit/3503d07554f46d23b3a62139bfca7e7c4899eb4c))
* restrict an outsider's run, close fork-branch and upload_file paths, and fix harness timeouts and catalogue seeding ([#151](https://github.com/infraweaver-io/infraweaver-action/issues/151)) ([4b25900](https://github.com/infraweaver-io/infraweaver-action/commit/4b25900e7f9fb7e13bda45a30e4c3bc6af693f64))
* review fixes and remaining tracker items ([#137](https://github.com/infraweaver-io/infraweaver-action/issues/137)) ([b178ae5](https://github.com/infraweaver-io/infraweaver-action/commit/b178ae536c58c7a5936f663259b98967c32371ed))
* **review:** draw the diagram in the sandbox without blocking, and give no binding verdict from an unbound run ([#171](https://github.com/infraweaver-io/infraweaver-action/issues/171)) ([1f898d5](https://github.com/infraweaver-io/infraweaver-action/commit/1f898d5e6ba458fc54b8f094e1fa621f549fa3dd))
* **review:** place diagram findings on the node of their own environment and root ([#172](https://github.com/infraweaver-io/infraweaver-action/issues/172)) ([bd9ddff](https://github.com/infraweaver-io/infraweaver-action/commit/bd9ddff55e0fea08e951c3c74e11f598ac41151d))
* **sandbox:** give terraform plan no GitHub host and limit init to the hosts the tree's modules and providers name ([#170](https://github.com/infraweaver-io/infraweaver-action/issues/170)) ([0ade45c](https://github.com/infraweaver-io/infraweaver-action/commit/0ade45cd5cd19d89d3a554d4ad884579ea6f20f3))
* **sandbox:** resolve the launcher programs from root-owned directories and seal the hook scripts read-only ([#152](https://github.com/infraweaver-io/infraweaver-action/issues/152)) ([a7d0777](https://github.com/infraweaver-io/infraweaver-action/commit/a7d0777a95682051de7e961ca186249408d6cd58))
* **sandbox:** seal relative paths and give the shell its own home ([#155](https://github.com/infraweaver-io/infraweaver-action/issues/155)) ([f977845](https://github.com/infraweaver-io/infraweaver-action/commit/f977845cc9e7f42b7413fece86e9d00cceedf957))
* **scanners:** run tree-reading scanners in the sandbox ([#161](https://github.com/infraweaver-io/infraweaver-action/issues/161)) ([30185b9](https://github.com/infraweaver-io/infraweaver-action/commit/30185b95b74400b5b4d1af8c214ba7be3fbd96ee))
* **security:** deny unsafe_overrides by name family and case ([#108](https://github.com/infraweaver-io/infraweaver-action/issues/108)) ([97704ac](https://github.com/infraweaver-io/infraweaver-action/commit/97704ac5bb1f91f3893c2ae3cb2ce77a69a6d99b))
* **security:** keep the job token and forwarded comments out of trusted paths ([#107](https://github.com/infraweaver-io/infraweaver-action/issues/107)) ([d0fd887](https://github.com/infraweaver-io/infraweaver-action/commit/d0fd887f08f576ec5c2281792ff80fcc3bd590d8))
* **security:** match the Cloud's revoke contract, treating 401 and 404 as done ([#130](https://github.com/infraweaver-io/infraweaver-action/issues/130)) ([a393b89](https://github.com/infraweaver-io/infraweaver-action/commit/a393b89bd99ba6146f78c0f7ef8098459ce6c784))
* **security:** revoke the run's Cloud token when the post step runs ([#121](https://github.com/infraweaver-io/infraweaver-action/issues/121)) ([ff056ac](https://github.com/infraweaver-io/infraweaver-action/commit/ff056ac86fe3927a24255c17bb2a0ec5590b9094))
* **setup:** create one temp dir per run and install each agent CLI into its own directory ([#111](https://github.com/infraweaver-io/infraweaver-action/issues/111)) ([f1a3c1e](https://github.com/infraweaver-io/infraweaver-action/commit/f1a3c1e766ae7ed8664fd0fda5d606d00716c666))
* stop reporting scanners that never ran as clean ([#104](https://github.com/infraweaver-io/infraweaver-action/issues/104)) ([9c6211d](https://github.com/infraweaver-io/infraweaver-action/commit/9c6211d1e065edaca4e496479e926f9065ea5ed8))
* **terraform:** close three gaps that let a committed secret through ([47fde76](https://github.com/infraweaver-io/infraweaver-action/commit/47fde7618203a5d6ece780e18a0136c6ceb56a92))
* **terraform:** count a validate with no report and a failed variable-file run as gaps ([#113](https://github.com/infraweaver-io/infraweaver-action/issues/113)) ([3b178e3](https://github.com/infraweaver-io/infraweaver-action/commit/3b178e30222cddda5f32d52409b38896d2f14cd0))
* **terraform:** run engine Terraform in the shell sandbox ([#157](https://github.com/infraweaver-io/infraweaver-action/issues/157)) ([bf38ea6](https://github.com/infraweaver-io/infraweaver-action/commit/bf38ea6fd7ea3509b01f819d0a96f7683ab71a03))


### Performance

* cache the agent CLIs' platform tarballs between runs and skip the OpenCode install when no model runs ([#128](https://github.com/infraweaver-io/infraweaver-action/issues/128)) ([8096b05](https://github.com/infraweaver-io/infraweaver-action/commit/8096b05d7697ce31ad428d4a93df1e421f69d05c))
* **git:** run long git calls asynchronously ([#143](https://github.com/infraweaver-io/infraweaver-action/issues/143)) ([58c4d77](https://github.com/infraweaver-io/infraweaver-action/commit/58c4d775c5cbd489f70d796a5111c4cb1ddd6dbd))
* **terraform:** page the scan result, render the plan text from the saved plan and keep only clean scans in the cache ([#112](https://github.com/infraweaver-io/infraweaver-action/issues/112)) ([38ac8a4](https://github.com/infraweaver-io/infraweaver-action/commit/38ac8a4be42debb0d3491458f8e71fb39db40500))


### Refactoring

* **agents:** share quota, tool-call and stderr handling between the Claude and OpenCode harnesses ([#145](https://github.com/infraweaver-io/infraweaver-action/issues/145)) ([585cb10](https://github.com/infraweaver-io/infraweaver-action/commit/585cb10e58c593cc6c4323b384f42259f2d1c8e0))
* **config:** read environment through one typed module ([#142](https://github.com/infraweaver-io/infraweaver-action/issues/142)) ([1b2dabc](https://github.com/infraweaver-io/infraweaver-action/commit/1b2dabc61ce53c1c1afcbaa3635fe52104e2138b))
* **mcp:** split guardrails into four modules and build the comment footer in one helper ([#148](https://github.com/infraweaver-io/infraweaver-action/issues/148)) ([1f30ab5](https://github.com/infraweaver-io/infraweaver-action/commit/1f30ab5420af4093ece9a40d5e74ee6b77906087))


### Documentation

* **action:** describe the diagram input's output as a graph of the changed resources ([#191](https://github.com/infraweaver-io/infraweaver-action/issues/191)) ([11579b8](https://github.com/infraweaver-io/infraweaver-action/commit/11579b838b67543b971772bb9c9911af311973a5))
* call the open-source part the Infraweaver Action ([#175](https://github.com/infraweaver-io/infraweaver-action/issues/175)) ([8bcabc1](https://github.com/infraweaver-io/infraweaver-action/commit/8bcabc17e951d5cd2c2ed86ceb07c187867c15ab))
* offer a commercial licence and use a neutral module-fetch example ([#174](https://github.com/infraweaver-io/infraweaver-action/issues/174)) ([fd5bbb5](https://github.com/infraweaver-io/infraweaver-action/commit/fd5bbb5d3e74bde29712a4ec8216557b6beff3ff))
* stop caching a Terraform provider directory the sandbox never reads ([#168](https://github.com/infraweaver-io/infraweaver-action/issues/168)) ([eb523cb](https://github.com/infraweaver-io/infraweaver-action/commit/eb523cb885a4ef0ec255ea5c7c1f48535fc01120))


### Build & Dependencies

* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.292 to 2.1.323 ([#115](https://github.com/infraweaver-io/infraweaver-action/issues/115)) ([98850c1](https://github.com/infraweaver-io/infraweaver-action/commit/98850c1aac81dcef62d0d48abf42a9d57865ddf9))
* **deps-dev:** bump @anthropic-ai/claude-code from 2.1.323 to 2.1.325 ([#166](https://github.com/infraweaver-io/infraweaver-action/issues/166)) ([5111d2c](https://github.com/infraweaver-io/infraweaver-action/commit/5111d2c8f24b19f6269dec1270c47b5110834c86))
* **deps-dev:** bump arktype from 2.2.7 to 2.2.9 ([#91](https://github.com/infraweaver-io/infraweaver-action/issues/91)) ([75cd8de](https://github.com/infraweaver-io/infraweaver-action/commit/75cd8de91d6802c170aa9d117123d828e814f362))
* **deps-dev:** bump opencode-ai from 1.18.35 to 1.19.5 ([#101](https://github.com/infraweaver-io/infraweaver-action/issues/101)) ([3341b39](https://github.com/infraweaver-io/infraweaver-action/commit/3341b39161386a093f8263cf4d97bd0d6ec2e8bf))
* **deps-dev:** bump the npm-minor-patch group across 1 directory with 16 updates ([#116](https://github.com/infraweaver-io/infraweaver-action/issues/116)) ([5298c45](https://github.com/infraweaver-io/infraweaver-action/commit/5298c45742c548329d1dcb1371769d853a9100c2))
* **deps-dev:** bump the npm-minor-patch group with 3 updates ([#164](https://github.com/infraweaver-io/infraweaver-action/issues/164)) ([e033498](https://github.com/infraweaver-io/infraweaver-action/commit/e03349860e65184e0073317eef1e931c12b58e7c))
* **deps-dev:** pin @types/node to the Node 24 line the action runs on ([#144](https://github.com/infraweaver-io/infraweaver-action/issues/144)) ([9dcc307](https://github.com/infraweaver-io/infraweaver-action/commit/9dcc30740a06c22e47f5121f82b7945f0e4c5b9a))
* **deps:** bump opencode-ai, arktype, claude-code, vitest, fastmcp, knip and workflow actions ([#198](https://github.com/infraweaver-io/infraweaver-action/issues/198)) ([9813d57](https://github.com/infraweaver-io/infraweaver-action/commit/9813d57be4433a2c2f0c34946613877ac88b104e))
* **deps:** bump ubuntu from 24.04 to 26.04 ([#167](https://github.com/infraweaver-io/infraweaver-action/issues/167)) ([d8bc647](https://github.com/infraweaver-io/infraweaver-action/commit/d8bc6477c75f19594a02cfcb828d305e76c8a6b7))
* **review:** draw diagrams with Terragram CLI 0.2.0 and pass the graph's roots to it ([#173](https://github.com/infraweaver-io/infraweaver-action/issues/173)) ([697849d](https://github.com/infraweaver-io/infraweaver-action/commit/697849d92171daf350ecdadc2ae843128eaf5b6e))

## [0.3.14](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.13...v0.3.14) (2026-10-06)


### Bug Fixes

* **mcp:** accept set_output's value under the output's own name ([#76](https://github.com/infraweaver-io/infraweaver-action/issues/76)) ([7f8b1ce](https://github.com/infraweaver-io/infraweaver-action/commit/7f8b1ce0ce9465f32d901e2f8f6d2823699879a0))
* **terraform:** drop betterleaks matches that only name a secret store ([#75](https://github.com/infraweaver-io/infraweaver-action/issues/75)) ([2cb4765](https://github.com/infraweaver-io/infraweaver-action/commit/2cb4765b59bb3f577ef97bf971f356b2f771eba4))

## [0.3.13](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.12...v0.3.13) (2026-10-06)


### Bug Fixes

* **agents:** count opencode reasoning tokens against the token quota ([#71](https://github.com/infraweaver-io/infraweaver-action/issues/71)) ([ec9318c](https://github.com/infraweaver-io/infraweaver-action/commit/ec9318c97ed8952f783d555c57514150b8335ad1))
* **mcp:** split git command lines with shell quoting rules ([#72](https://github.com/infraweaver-io/infraweaver-action/issues/72)) ([04b3285](https://github.com/infraweaver-io/infraweaver-action/commit/04b32854da4878a3ad60dfd238c8b9b16ab2fc6e))
* **review:** count each blocking finding once in the review verdict ([#69](https://github.com/infraweaver-io/infraweaver-action/issues/69)) ([41c7727](https://github.com/infraweaver-io/infraweaver-action/commit/41c77270b4bb390c21250b7334f359479418d9a9))
* **review:** pair undeclared renames resource to resource ([#68](https://github.com/infraweaver-io/infraweaver-action/issues/68)) ([8c75620](https://github.com/infraweaver-io/infraweaver-action/commit/8c756206927bea8ae60c8e04bb21980ba5d6c110))
* **review:** rank, fold and gate comments past the limit without loss ([#70](https://github.com/infraweaver-io/infraweaver-action/issues/70)) ([cbd3390](https://github.com/infraweaver-io/infraweaver-action/commit/cbd3390dbb8aac605549f82e80c47d4727f0daa5))
* **terraform:** keep a finding's site from the scan that reported it ([#67](https://github.com/infraweaver-io/infraweaver-action/issues/67)) ([0d10481](https://github.com/infraweaver-io/infraweaver-action/commit/0d104817b185a27daac5279279dc9f706dada242))
* **terraform:** keep an open remediation PR's branch across renames ([#66](https://github.com/infraweaver-io/infraweaver-action/issues/66)) ([b233cdf](https://github.com/infraweaver-io/infraweaver-action/commit/b233cdf344e3bda2441f09be201de933a9d724f2))
* **terraform:** require a relevel move's key on the repeating level ([#63](https://github.com/infraweaver-io/infraweaver-action/issues/63)) ([3e9db18](https://github.com/infraweaver-io/infraweaver-action/commit/3e9db18b59c7a3d79c16a952fb9184c0bee9a649))
* **terraform:** scope report_only to a library's own code, not its roots ([#64](https://github.com/infraweaver-io/infraweaver-action/issues/64)) ([9ede5c9](https://github.com/infraweaver-io/infraweaver-action/commit/9ede5c96b4915039259ad191d2d93d21386640b0))
* **terraform:** tighten hardcoded-secret-argument on both error sides ([#65](https://github.com/infraweaver-io/infraweaver-action/issues/65)) ([b4ad61c](https://github.com/infraweaver-io/infraweaver-action/commit/b4ad61ca05210336ccc1309888dc55479e9cce06))


### Build & Dependencies

* **deps:** bump @infraweaver-io/models to 0.1.7 ([#74](https://github.com/infraweaver-io/infraweaver-action/issues/74)) ([b0c5352](https://github.com/infraweaver-io/infraweaver-action/commit/b0c5352147708cc4d140acf486d87abdf417e6f2))

## [0.3.12](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.11...v0.3.12) (2026-10-05)


### Bug Fixes

* **terraform:** count a fix on one resource while its rule fires on another ([#61](https://github.com/infraweaver-io/infraweaver-action/issues/61)) ([9b5bb6c](https://github.com/infraweaver-io/infraweaver-action/commit/9b5bb6cfe8c6a511da8c3c7e4ae1a5f04c5677fe))

## [0.3.11](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.10...v0.3.11) (2026-10-04)


### Features

* **terraform:** leave examples and reusable-module repos alone in Refactor ([#58](https://github.com/infraweaver-io/infraweaver-action/issues/58)) ([aed1839](https://github.com/infraweaver-io/infraweaver-action/commit/aed1839fa6cc28cc4f9ed11d173caa4d13891c90))
* **terraform:** report a credential written into the configuration ([#54](https://github.com/infraweaver-io/infraweaver-action/issues/54)) ([3a0560f](https://github.com/infraweaver-io/infraweaver-action/commit/3a0560f018dfad806cff08ce79394bd702fc6afe))


### Bug Fixes

* **agents:** count cache reads at their price against the token quota ([#55](https://github.com/infraweaver-io/infraweaver-action/issues/55)) ([90fc789](https://github.com/infraweaver-io/infraweaver-action/commit/90fc789e1d9b31d67919c49f82fe08a12031e6d1))
* **mcp:** accept the git call forms models write, still refusing flags ([#57](https://github.com/infraweaver-io/infraweaver-action/issues/57)) ([fc119f5](https://github.com/infraweaver-io/infraweaver-action/commit/fc119f5eb61852438ecd9349528a39c7fd0bcb22))
* **terraform:** name a remediation branch for the base its PR targets ([#56](https://github.com/infraweaver-io/infraweaver-action/issues/56)) ([689adf5](https://github.com/infraweaver-io/infraweaver-action/commit/689adf5148650c9fbfc3709e941641ad2607d6c1))

## [0.3.10](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.9...v0.3.10) (2026-10-04)


### Bug Fixes

* **review:** post no progress comment after the review is submitted ([#52](https://github.com/infraweaver-io/infraweaver-action/issues/52)) ([25e28e7](https://github.com/infraweaver-io/infraweaver-action/commit/25e28e725aff66777941c925f9f72112a2d5283a))

## [0.3.9](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.8...v0.3.9) (2026-10-04)


### Bug Fixes

* **review:** never pair a resource with one of another type as a rename ([#49](https://github.com/infraweaver-io/infraweaver-action/issues/49)) ([6bffd39](https://github.com/infraweaver-io/infraweaver-action/commit/6bffd39546f06871120f550267dc9878660979ca))
* **review:** post a judgement that repeats across files once ([#51](https://github.com/infraweaver-io/infraweaver-action/issues/51)) ([b305c0d](https://github.com/infraweaver-io/infraweaver-action/commit/b305c0d6b5a4236edaedb6ef59370a0df554a7c3))

## [0.3.8](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.7...v0.3.8) (2026-10-03)


### Features

* added azure and gcp test cases + fixes ([4cc7a95](https://github.com/infraweaver-io/infraweaver-action/commit/4cc7a9592905437eb34c9069a852a74795f0ec3b))
* async terraform tooling, module findings on the call, safer refactor runs ([f5b21bb](https://github.com/infraweaver-io/infraweaver-action/commit/f5b21bb9f77132fdbf412b4d86fbde62fae8e31c))
* **consolidation:** enhance module call handling in consolidation groups ([4e38e93](https://github.com/infraweaver-io/infraweaver-action/commit/4e38e938a24b33cd15597a95e7d96437fffd687a))
* opt-in betterleaks secret scan, checkov severity table, refactor proof fixes ([bb955d5](https://github.com/infraweaver-io/infraweaver-action/commit/bb955d55b4e13992a5846dc55cdd5cbebe123c05))
* **review:** limit inline review comments and name renames without moved ([#47](https://github.com/infraweaver-io/infraweaver-action/issues/47)) ([cecf6aa](https://github.com/infraweaver-io/infraweaver-action/commit/cecf6aa8e67515df428503892ffdeeba4688d303))
* **terraform:** implement tree layout for variable file mapping and root module resolution ([58b46b3](https://github.com/infraweaver-io/infraweaver-action/commit/58b46b32e8af8fd504e04bb320db95c329c6f2af))


### Bug Fixes

* recommend the [@v0](https://github.com/v0).3 release float in the PR-gate workflow snippet ([9e9443e](https://github.com/infraweaver-io/infraweaver-action/commit/9e9443e5b370df039013a5a0bfc3ff22a13079f5))
* refactor substitution evaluation and enhance opaque module change handling ([4ac1dbb](https://github.com/infraweaver-io/infraweaver-action/commit/4ac1dbb46034d1ea15f4b63ad9007bb4685411ab))
* **refactor:** prove values everywhere, one PR per change, stop on inherited errors ([91de1c7](https://github.com/infraweaver-io/infraweaver-action/commit/91de1c70a231cc397af98470c831205c25359f0f))
* **terraform:** close three refactor-proof gaps found by mutation testing ([#48](https://github.com/infraweaver-io/infraweaver-action/issues/48)) ([c5f7f1c](https://github.com/infraweaver-io/infraweaver-action/commit/c5f7f1cb0693c2b56d5545859ebafd11fcc2de48))

## [0.3.7](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.6...v0.3.7) (2026-10-01)


### Bug Fixes

* **build:** add the @stryker-mutator/vitest-runner patch the lockfile pins ([bd57a5d](https://github.com/infraweaver-io/infraweaver-action/commit/bd57a5d47ffc1d67c4b92a49ef5e4566729be6dd))

## [0.3.6](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.5...v0.3.6) (2026-10-01)


### Features

* add AWS IAM Policy module with complete implementation ([78ab2eb](https://github.com/infraweaver-io/infraweaver-action/commit/78ab2ebee2e497da6bd0094977cad3abd482eb36))
* close the Terraform review loop — verdict, apply command, self-resolving threads and a required-check gate ([d29da92](https://github.com/infraweaver-io/infraweaver-action/commit/d29da925faf3beaecdd825c0deacfff3fd6011f2))
* enhance egress isolation handling in scanner tools ([58fccf8](https://github.com/infraweaver-io/infraweaver-action/commit/58fccf83aa60b89c85416a3c62910c43299889d7))
* enhance policy gate handling and improve test coverage ([d6d5efb](https://github.com/infraweaver-io/infraweaver-action/commit/d6d5efb9e713af2a7dbbfe32f00b521daba7a64f))
* enhance review and scanning functionality with new tests and improved handling ([d2aed50](https://github.com/infraweaver-io/infraweaver-action/commit/d2aed502001ff9db08b54a61d9c3a75dcea0bb8f))
* enhance run context with policy rules availability and improve error handling ([567d12b](https://github.com/infraweaver-io/infraweaver-action/commit/567d12bd3962d921bdb164bc2f637843b6011c75))
* enhance standards reporting and scanner handling ([92dc560](https://github.com/infraweaver-io/infraweaver-action/commit/92dc560a07be2d590497a343d4e7192722c7a633))
* enhance telemetry functionality and add tests ([a24d630](https://github.com/infraweaver-io/infraweaver-action/commit/a24d630887d28dedd184eb6b3c871a5a7622e67e))
* enhance terratag functionality and error handling ([be1bb8d](https://github.com/infraweaver-io/infraweaver-action/commit/be1bb8d0e0e5840d361b6cfbdf35635e5d3dd9c1))
* implement subagent limits and mode scoping for improved resource management ([09e0393](https://github.com/infraweaver-io/infraweaver-action/commit/09e0393614682641b9ba15b71fa97215f2d88f69))
* implement terraform_tag tool for in-place tagging of resources with allowed paths enforcement ([02766d1](https://github.com/infraweaver-io/infraweaver-action/commit/02766d1adadf42e34c5405ec480765c3ca2e98b3))
* **policy-gate:** implement policy gate evaluation and reporting ([0e061f6](https://github.com/infraweaver-io/infraweaver-action/commit/0e061f638ec92ee96f82dfeed31d7a797ce3b357))
* review customer Terraform pull requests against their base ([83a3d65](https://github.com/infraweaver-io/infraweaver-action/commit/83a3d654ca4f00936060fc0c34bf343ebf5d9ab5))
* **tests:** add comprehensive unit tests for Codex OAuth, OpenCode models, Vertex credentials, learnings persistence, GitHub workflow patching, and tarball caching ([8fe2c65](https://github.com/infraweaver-io/infraweaver-action/commit/8fe2c652acbee044610d6930aa9536c280fffca1))
* update model documentation and improve test coverage for subagent models ([20488bd](https://github.com/infraweaver-io/infraweaver-action/commit/20488bd1473ab95d867fb117f4fd181a229fa2b0))


### Bug Fixes

* enhance proxy model handling and update environment configuration ([a65e247](https://github.com/infraweaver-io/infraweaver-action/commit/a65e24745c3baa13e54c0629e02ca2ffb5513c81))
* refine mutation testing documentation and add slow test command ([1c697f5](https://github.com/infraweaver-io/infraweaver-action/commit/1c697f50f9e78b63c449d91fd0e74d0af2297766))
* repair HTML-escaped markdown from the model and keep eval scans out of the cases ([a005d46](https://github.com/infraweaver-io/infraweaver-action/commit/a005d4673cb6210837def61460e8122f9740bb10))
* update model references to latest versions in tests and documentation ([11dbe36](https://github.com/infraweaver-io/infraweaver-action/commit/11dbe3648c39b7389c4cca1f6df2e23fa08748e7))

## [0.3.5](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.4...v0.3.5) (2026-09-05)


### Features

* Add fixtures for unused house modules and competing candidates ([9b99e44](https://github.com/infraweaver-io/infraweaver-action/commit/9b99e44cd5f1d312926021339cb6ba1dd9443748))
* add static runner for fixture contracts and tfautomv cross-check ([1f8d939](https://github.com/infraweaver-io/infraweaver-action/commit/1f8d939de3488a20e5484e609e920179b10bf6bf))
* add vendored corpus integrity tests and update state files for resource movements ([beff571](https://github.com/infraweaver-io/infraweaver-action/commit/beff571982951565bb02e72c4059c51b8392ac2b))
* enhance cloud report functionality with idempotency and retry logic ([be6c0b8](https://github.com/infraweaver-io/infraweaver-action/commit/be6c0b8a9efb3a719aa6ce5caabc51989b4acb0c))
* enhance module extraction and PR handling ([bebc1b9](https://github.com/infraweaver-io/infraweaver-action/commit/bebc1b9825bb437f22545f07aaddc4bd5d32a365))
* enhance provider upgrade process with value change detection ([bda4880](https://github.com/infraweaver-io/infraweaver-action/commit/bda48802639b1f48e054185a7c93878d66f93a9b))
* enhance support for .tofu files in Terraform processing and guardrails ([d0b3885](https://github.com/infraweaver-io/infraweaver-action/commit/d0b38852d277546e98a9fae7d324912851ef07af))
* implement matchesRouteSentinel utility for consistent route matching across agents to reduce duplication ([a76cb2d](https://github.com/infraweaver-io/infraweaver-action/commit/a76cb2d9a94c7a8d512a5727931c98bd3ee1b572))
* implement module catalogue precedence for internal vs public modules ([dbd22b9](https://github.com/infraweaver-io/infraweaver-action/commit/dbd22b961566cb104077a02120e74fcbec423a88))
* refactor agent execution with watchdogs and prepare runtime phases ([7ccaf06](https://github.com/infraweaver-io/infraweaver-action/commit/7ccaf0654de8f7acd72fac2a420824a7f762a534))
* refactor policy authoring and testing modules ([9a3b8fa](https://github.com/infraweaver-io/infraweaver-action/commit/9a3b8fa21fbcae40b15e3d78b33ee28f383fcd2d))
* refactor Terraform workspace handling and improve code organization ([9b91922](https://github.com/infraweaver-io/infraweaver-action/commit/9b919228c5b552845b7f6d5d12344a6421aa9dbc))
* **refactor:** enhance attribution for git-sourced modules and improve version guard logic ([d8e6e66](https://github.com/infraweaver-io/infraweaver-action/commit/d8e6e66130ab7c2a39c29c94c0b041b4d991f891))
* **terraform:** add root consolidation and harden refactor gates ([402cf64](https://github.com/infraweaver-io/infraweaver-action/commit/402cf64c8f74d2d4a724dec500a1697bae61d347))
* **terraform:** add support for reading fetched registry module directories ([5cd8912](https://github.com/infraweaver-io/infraweaver-action/commit/5cd891289bf6bd812dd2a2435d0122a2cb5bf633))
* **terraform:** implement caching for parseBlocks and enhance tree reading limits ([a23772e](https://github.com/infraweaver-io/infraweaver-action/commit/a23772e372c451777e760f63f2f441a80a8fab98))
* **terraform:** introduce asynchronous subprocess handling and refactor tools ([f040405](https://github.com/infraweaver-io/infraweaver-action/commit/f040405d3ee90637de64726ceb0e5c6c623b6016))


### Bug Fixes

* implement unused exports check and enhance assessment logic ([3ec63b6](https://github.com/infraweaver-io/infraweaver-action/commit/3ec63b61f9f578d774e026b5f7ceac076eb48144))
* **mcp:** deny the dashboard tool to subagents, bound the serial fan-outs ([6b0250c](https://github.com/infraweaver-io/infraweaver-action/commit/6b0250cf368c36c7c0bc385187b3ecbb4c50aff9))
* refactored and enhanced various components for improved functionality and maintainability ([7bad9d1](https://github.com/infraweaver-io/infraweaver-action/commit/7bad9d1fd70a257fc7da3bf0014b0ecd07510810))
* update comments in report-wire.json for clarity and consistency ([04120c5](https://github.com/infraweaver-io/infraweaver-action/commit/04120c51879b734fbf884d4ec6129dc9b08b645d))
* update unused exports count and improve error detection ([073ed87](https://github.com/infraweaver-io/infraweaver-action/commit/073ed87a8c6eddc7617cc8d4d6ac0676a9479cf7))


### Performance

* add benchmarking for native scan and optimize line mapping ([873d341](https://github.com/infraweaver-io/infraweaver-action/commit/873d3412d2c285ff0b6d5bb0d8dde9a207e869a9))


### Refactoring

* change exported constants to local constants in various files ([1006fd1](https://github.com/infraweaver-io/infraweaver-action/commit/1006fd12931cde7560696d56f2cc3d46c4def868))
* enhance PR handling and security measures ([c556fb2](https://github.com/infraweaver-io/infraweaver-action/commit/c556fb2d280bfe84a6bc772ebf19e74cb88b3356))
* migrate from semver to verkits' versioning utilities ([932dad2](https://github.com/infraweaver-io/infraweaver-action/commit/932dad204f84baa179ce8ba000154d038db211ba))
* replace deprecated capWire function with import from report-contract ([6ea28dd](https://github.com/infraweaver-io/infraweaver-action/commit/6ea28dd7d1149b47a3a36d2f7d2a365460c41fd1))
* standardize error handling across MCP modules using errorMessage utility ([10f88de](https://github.com/infraweaver-io/infraweaver-action/commit/10f88defbc50fcc3752294a57ef7a3d5295412c1))
* update CODEOWNERS and fix references to nativeFsDenies in agent files ([db3f524](https://github.com/infraweaver-io/infraweaver-action/commit/db3f5245e910d8d1bfecc2e1e859e9b1b546607d))
* update version checks in workflows to avoid race conditions and improve error reporting ([ba76494](https://github.com/infraweaver-io/infraweaver-action/commit/ba764942acd1f184be2983d7c97a462158035cf3))
* updated the folder structure for the src/utils folder to make it easier to maintain ([c7a7144](https://github.com/infraweaver-io/infraweaver-action/commit/c7a7144dbfbe4e3ea604e8b7bc87a89c58b394f4))
* updated the main.ts file and split the functionality into separate concerns ([4a8b8c4](https://github.com/infraweaver-io/infraweaver-action/commit/4a8b8c474aa68b4e965e5059839c05f5c738b083))

## [0.3.4](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.3...v0.3.4) (2026-08-19)


### Documentation

* add release process documentation and required secrets ([788d267](https://github.com/infraweaver-io/infraweaver-action/commit/788d2678aa74461484d26f06a9d0b9dacdbdaabf))

## [0.3.3](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.2...v0.3.3) (2026-08-19)


### Bug Fixes

* **release:** exempt release-please's version badge from the readme-i18n stamp ([772d977](https://github.com/infraweaver-io/infraweaver-action/commit/772d9779bc2bcf90634d83e11b45aeac1c6cc8cd))

## [0.3.2](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.1...v0.3.2) (2026-08-19)


### Features

* add component field to release-please configuration ([c59a8ac](https://github.com/infraweaver-io/infraweaver-action/commit/c59a8ac099c717cfc12b751cec80198f464f0e32))

## [0.3.1](https://github.com/infraweaver-io/infraweaver-action/compare/v0.3.0...v0.3.1) (2026-08-19)


### Features

* add GitNexus code intelligence guidelines and update .gitignore for .claude directory ([3da3b45](https://github.com/infraweaver-io/infraweaver-action/commit/3da3b45f107a92ed3202fa5516616dd1e70195f7))
* added unit tests for review cleanup, run handling, and lifecycle management ([b65b951](https://github.com/infraweaver-io/infraweaver-action/commit/b65b951fad43770c2be870024dd3a951c533d88f))
* **contracts:** align the crosswalk, report and policy-rule contracts ([#21](https://github.com/infraweaver-io/infraweaver-action/issues/21)) ([168fbff](https://github.com/infraweaver-io/infraweaver-action/commit/168fbff3b6cc616ff3ebe4519319504aac09604c))
* **cost:** implement per-run cost quota and related error handling ([f57da5e](https://github.com/infraweaver-io/infraweaver-action/commit/f57da5e445ddb6460c41c8e268b9266a1d067842))
* enhance validation rules and error handling in policy rules and reports ([53bc07c](https://github.com/infraweaver-io/infraweaver-action/commit/53bc07cbf7f802b2c5adaac7a99a307abbdbf927))
* refactor agent usage types and improve subprocess output handling ([a9153eb](https://github.com/infraweaver-io/infraweaver-action/commit/a9153eb229556d0718a69f3baad0f078cf442291))
* **terraform:** add dialect detection, transform packs and cost analysis ([#19](https://github.com/infraweaver-io/infraweaver-action/issues/19)) ([2883ed9](https://github.com/infraweaver-io/infraweaver-action/commit/2883ed94c8206701099d944eb76f1862edebcb0a))
* update GitHub Actions workflows to support @infraweaver-io/* packages from GitHub Packages ([4c916f4](https://github.com/infraweaver-io/infraweaver-action/commit/4c916f46631929f8fe7aae63b6cdac8e8a18e802))
* **utils:** add the activity feed and split the terraform suite ([#16](https://github.com/infraweaver-io/infraweaver-action/issues/16)) ([cb5dc22](https://github.com/infraweaver-io/infraweaver-action/commit/cb5dc22c55ff28a8390ee811e6c06fc838ce1375))


### Bug Fixes

* **docs:** compare data, not bytes, in the action-inputs drift guard ([#17](https://github.com/infraweaver-io/infraweaver-action/issues/17)) ([9d77b43](https://github.com/infraweaver-io/infraweaver-action/commit/9d77b43d96e9a1691ac936e75e1582aa880d6fa2))
* rename the Cloud token prefix and extract the prompt modules ([#15](https://github.com/infraweaver-io/infraweaver-action/issues/15)) ([f8f8831](https://github.com/infraweaver-io/infraweaver-action/commit/f8f88319805dceb175c3588200b2d8ccbb6930e0))


### Refactoring

* extract shared utilities into @infraweaver-io/* packages ([3920038](https://github.com/infraweaver-io/infraweaver-action/commit/392003836dbaedf710db9a3c95d74518a5bfd5eb))
* refactor and clean up code across multiple files ([4429c4d](https://github.com/infraweaver-io/infraweaver-action/commit/4429c4d2be289e386e3109d48fc6d2675c17874f))
* rename fix-memory references to fix-library for consistency ([940c63a](https://github.com/infraweaver-io/infraweaver-action/commit/940c63a62c58f60a467632e1c110f6e476529b0b))
* **terraform:** tighten scan evidence, session handling and generated docs ([67caa29](https://github.com/infraweaver-io/infraweaver-action/commit/67caa2999348b40e877f71274021ce4178bade02))


### Documentation

* pin consumers to [@v0](https://github.com/v0).3 and document the versioning contract ([84bf100](https://github.com/infraweaver-io/infraweaver-action/commit/84bf1009e0bb214c0974ed7236c758812ba4e8a6))
* update comments to reflect correct API-key source in env.ts ([8b7588a](https://github.com/infraweaver-io/infraweaver-action/commit/8b7588a6d37109b4d84667a62732d57ea9a8fdc3))

## [0.3.0](https://github.com/infraweaver-io/infraweaver-action/compare/v0.2.0...v0.3.0) (2026-08-05)


### Features

* add release workflow for automated versioning and publishing to npm ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))
* enhance dependabot configuration with cooldown settings for package updates ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))


### Bug Fixes

* update GitHub repository references from infraweaver/test-repo to infraweaver-io/test-repo in various test files ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))
* update security tests to require a valid fixture PAT for testing ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))


### Refactoring

* clean up dependabot configuration by removing unused ignore section ([445e50d](https://github.com/infraweaver-io/infraweaver-action/commit/445e50d43d6ddecec46e374301a31f4a81e6f022))
* remove unused documentation checks from workflows ([9a882ec](https://github.com/infraweaver-io/infraweaver-action/commit/9a882ec595febbddcf7dff39c116ebe4d21f742b))
* update CLA Assistant workflow to skip bot PRs and enhance comments ([560f302](https://github.com/infraweaver-io/infraweaver-action/commit/560f302e0368fe6c317a0b75042dff26627c4a0b))

## [0.2.0](https://github.com/infraweaver-io/infraweaver-action/compare/infraweaver-v0.1.0...infraweaver-v0.2.0) (2026-08-05)


### Features

* add release workflow for automated versioning and publishing to npm ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))
* enhance dependabot configuration with cooldown settings for package updates ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))


### Bug Fixes

* update GitHub repository references from infraweaver/test-repo to infraweaver-io/test-repo in various test files ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))
* update security tests to require a valid fixture PAT for testing ([e936830](https://github.com/infraweaver-io/infraweaver-action/commit/e936830cbe278a6a3d39111d43b756f957986d67))


### Refactoring

* clean up dependabot configuration by removing unused ignore section ([445e50d](https://github.com/infraweaver-io/infraweaver-action/commit/445e50d43d6ddecec46e374301a31f4a81e6f022))
* remove unused documentation checks from workflows ([9a882ec](https://github.com/infraweaver-io/infraweaver-action/commit/9a882ec595febbddcf7dff39c116ebe4d21f742b))
