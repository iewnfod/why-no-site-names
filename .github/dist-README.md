# Generated build artifacts — do not edit

This branch is **generated and force-pushed by CI** on every push to `main`. Nothing here is
committed by hand, and any pull request against it will be overwritten.

Source rules, documentation and the contributing guide live on the
[`main` branch](https://github.com/iewnfod/why-no-site-names).

| Branch | Built from | Use it when |
|---|---|---|
| `dist` | `sources/` only (`pnpm build`) | you want the default list |
| `dist-all` | `sources/` + `optional/` (`pnpm build:all`) | you also want the optional categories |

Both branches carry the same files; `dist-all` additionally contains the rules from `optional/`
(`meta.includes_optional` is `true` there). The branch's commit message names the `main` commit it
was built from.

**License.** The data in this branch is licensed
[CC BY 4.0](https://github.com/iewnfod/why-no-site-names/blob/main/LICENSE-DATA) — keep the
attribution when you redistribute it. All trademarks belong to their respective owners; this
project is not affiliated with any of the listed websites.

> `dist-all` includes the `optional/gray-*.txt` files (`gray-software`, `gray-media`, `gray-ebooks`,
> `gray-netdisk`), which list cracked-software / piracy / drive-by-download sites by type. Inclusion is
> purely a domain-to-name mapping and is not an endorsement — assess the legal situation in your
> jurisdiction before shipping it.
