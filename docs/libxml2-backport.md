# Native libxml2 source backport

API, media worker and model gateway retain FFmpeg and the supported media
formats. PostgreSQL retains XML support. ClamAV retains its document parsers.
Their Docker recipes require the same native libxml2 source builder and verify
the replacement before producing a runtime image. No running installation is
updated by changing these recipes.

## Decision and provenance

On 2026-12-09 the [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2026-6653)
still lists the reviewed bookworm and trixie packages as affected. Trixie's
`2.12.7+dfsg+really2.9.14` package contains upstream **2.9.14**. The different
Debian version prefix does not prove a fix.

We use the exact backport shipped in Ubuntu's supported 24.04 source package,
identified by the [Ubuntu advisory](https://ubuntu.com/security/CVE-2026-6653)
and upstream commit
[`463bbeeca1805b5c4828f50d0fefc4eebaf620df`](https://github.com/GNOME/libxml2/commit/463bbeeca1805b5c4828f50d0fefc4eebaf620df).
The committed patch is extracted from the official Ubuntu
`2.9.14+dfsg-1.3ubuntu3.10` Debian archive. Its SHA-256, archive SHA-256, native
Debian source URLs, sizes and checksums are recorded in
`configs/dependencies/libxml2/sources.lock.json`. The patch retains its original
author and license context; runtime artifacts include Debian's COPYRIGHT.

The disposable builder authenticates the native Debian source DSC using Debian
keyrings, checks every source download against the committed SHA-256 and exact
size, unpacks the distro source including its native patches and applies the
vendor backport with **zero fuzz**. Native Debian build rules and compiler
hardening options are retained. The Python bindings are not built; application
Python dependencies remain governed by `backend/uv.lock`.

The resulting versions are deliberately native versions with a local suffix:

| Suite | Native source | Local package |
| --- | --- | --- |
| Debian 12 / bookworm | `2.9.14+dfsg-1.3~deb12u6` | `2.9.14+dfsg-1.3~deb12u6+analyst1` |
| Debian 13 / trixie | `2.12.7+dfsg+really2.9.14-2.1+deb13u3` | `2.12.7+dfsg+really2.9.14-2.1+deb13u3+analyst1` |

These are Analyst Lab builds derived from a supported vendor patch, not Debian
or Ubuntu vendor binaries. A changed native baseline stops the build/install
and requires a source-lock review; it is never silently downgraded. Source
checksums and build instructions are repeatable inputs. A byte-identical
independent rebuild is not claimed: compiler and build-package inventories are
recorded in each provenance file.

## Bounded verification

`.github/workflows/os-parser.yml` builds bookworm/trixie on native amd64 and
arm64 public runners, with two jobs at most and a 30-minute timeout per job.
Only the runtime `.deb`, a small legacy XML executable, COPYRIGHT, provenance
and SHA256SUMS leave the builder. No images, application data, credentials or
antivirus databases are uploaded. Build tools stay in the disposable builder.

A fixed ordinary XML consumer is compiled **before** the patch against the
native distro headers and runs against both libraries. It covers plain XML,
namespaces/Unicode, CDATA and a single ordinary internal entity, without
external resources. Exported symbols must remain a superset and the SONAME
must remain `libxml2.so.2`. Upstream adversarial regression corpora are not run.

The official vendor patch appends fields to `xmlEntity` and `xmlParserInput`.
Existing field offsets are checked separately using pre/post headers; the
structure sizes grow and are reported. Symbol/offset checks plus an ordinary
legacy consumer are **not a general ABI certification** for arbitrary software
that allocates these public structures itself. The actual PostgreSQL XML,
ClamAV document scanning and FFmpeg/application media regressions remain
required acceptance evidence for the candidate images.

To reproduce a package on an adequately resourced disposable Docker host:

```bash
docker build --file configs/docker/libxml2-backport.Dockerfile \
  --build-arg DEBIAN_SUITE=trixie --target artifact \
  --output type=local,dest=/tmp/analyst-parser-trixie .
```

Use the native matching architecture. The ordinary runtime probe is installed
as `/usr/local/bin/analyst-xml-probe`; runtime provenance and license are at
`/usr/share/analyst-parser/`. The installer verifies the distro, architecture,
package name/version, complete artifact checksums and legacy probe.

## Release limits

No gate should be accepted from this document or a package build alone.
Acceptance must name exact candidate image digests, package/provenance hashes,
architectures and consumer test results. Run a fresh inventory/triage against
those candidates. Scanners can still match the native upstream version after
a real source backport; record source evidence for this specific CVE rather
than hiding the package identity or broadly ignoring libxml2 findings.

This patch targets CVE-2026-6653 only. Other OS findings, MinIO support and
production infrastructure/backup requirements are separate work. The native
package fix does not certify external production readiness.
