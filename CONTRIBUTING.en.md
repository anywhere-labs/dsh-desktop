# Contributing

Thank you for wanting to contribute to DSH Desktop. This is a community project — whether you are a regular user, a plugin author, or a developer, there is a way to contribute that fits you.

## Regular users: use, report, and spread the word

- Report problems or odd behavior in an [issue](https://github.com/anywhere-labs/deepseek-harness-desktop/issues): include your operating system (macOS / Windows / Linux), application version, and reproduction steps.
- Feature ideas and improvement suggestions are welcome as issues too.
- Join the [community channels](README.en.md#community) (WeChat group, QQ group, Discord) and help other users.
- Write tutorials or experience posts, or help improve and translate the documentation.
- Suggest ecosystem projects for the [related links](README.en.md#friendly-links) section.

## Plugin authors: extend the ecosystem

DSH is built around plugins. If you write plugins, start with:

- [Plugin development](docs/plugin-development.en.md): how to write ordinary DSH plugins and Desktop plugins.
- [DSH plugin ecosystem manifesto](docs/plugin-ecosystem.en.md): our vision of an open, composable, sustainable ecosystem, and the three principles — composition first, declare clearly, compatibility first.
- [DSH Community Fabric Draft](dsh-community-fabric/README.md): join the public discussion of manifests, capabilities, Host Descriptors, and event contracts.
- [Community Market design](dsh-community-market/docs/market-shell.md): how the future market will discover plugins and why listing is not a security review.

Plugins that follow the manifesto coexist better with other plugins and will be easier to discover and trust in the marketplace when it ships.

## Developers: contribute code

### Development environment

```sh
git submodule update --init --recursive
corepack yarn install --immutable
corepack yarn check   # full headless gate: build, typecheck, tests, and smokes
corepack yarn dev     # launch Next in a graphical session (or corepack yarn fast:dev for faster local iteration)
# To launch Beta instead, use corepack yarn dev:beta
```

On Windows, `yarn check`, `yarn build`, and packaging require Visual Studio C++ Build Tools (MSVC + Windows SDK) to compile the native Office preview shared-texture addons for Beta/Next, and Windows packaging also requires the .NET 10 SDK. Local `yarn dev` and `yarn fast:dev` runs warn and continue with fallbacks when those toolchains are not installed.

### Repository boundaries (please read before starting)

- `deepseek-harness/` is the pinned upstream submodule. **Desktop development never edits files inside it**; upstream updates land through separate pin commits.
- The actively maintained Desktop channels are Beta (`dsh-plugin-desktop-beta/`) and Next (`dsh-desktop-next/`). Changes do not sync automatically between them.
- For changes shared by both channels, develop and test in Beta first, then run `corepack yarn sync:beta-to-next` to sync them to Next. Before committing, run `corepack yarn check:desktop-variants` and verify both channels.
- Stable (`dsh-plugin-desktop/`) is no longer maintained. In this directory, only edit shared helpers and `native-ui/` modules that Beta or Next still imports. Run `corepack yarn test:stable-shared` after changing them.
- `dsh-community-fabric/` holds the draft community interoperability standard and `dsh-community-market/` implements the plugin marketplace. Both share the root Yarn workspace with the Desktop packages.
- Builds, typechecks, unit tests, and smoke checks must stay headless-safe.

### Commits and pull requests

- Use conventional commit messages (for example `fix(desktop): ...`, `docs: ...`).
- Run `yarn check` and keep it green before committing.
- After changing production dependencies, run `yarn workspace dsh-plugin-desktop verify:notices` to refresh the third-party notices and commit the updated `dsh-plugin-desktop/THIRD_PARTY_NOTICES.md`.
- Documentation changes should stay bilingual and update the `README.i18n.yaml` hash record.
- Describe the change, its motivation, and how it was verified in the PR; merge after CI passes.

## Join the technical team

If you would like to join our technical team, contact us at [t4wefan@qq.com](mailto:t4wefan@qq.com).

## Code of conduct

Be kind and respectful, and stick to the topic. We want a community that welcomes newcomers. The [Contributor Covenant](CODE_OF_CONDUCT.en.md) applies to all project spaces.
