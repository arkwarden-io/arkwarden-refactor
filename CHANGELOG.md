# Changelog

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
