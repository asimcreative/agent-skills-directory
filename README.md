# Agent Skills Directory

A searchable index of public agent skills (SKILL.md files) found on GitHub. It lists each skill's name, a short description, the repository, stars, license and last push date, and links to the original source. It is a static site on GitHub Pages: no server, no account, no API key in the browser.

**Live site:** https://asimcreative.github.io/agent-skills-directory/

[![Watch the demo video](docs/poster.png)](https://asimcreative.github.io/agent-skills-directory/docs/demo.mp4)

**[Watch the demo video](https://asimcreative.github.io/agent-skills-directory/docs/demo.mp4)** (45 seconds, no sound, with subtitles)

If the directory helps you find a skill, a ⭐ star on GitHub helps other people find it.

Listings link to their original authors. Skills are not reviewed by us; read a skill before you install it.

## What it is

Agent skills are folders with a SKILL.md file: YAML front matter with a `name` and a `description`, then instructions an AI coding agent loads when the task matches. Thousands of them sit in public GitHub repositories, spread over personal repos, company repos and collections. This project finds them, keeps a small metadata record for each, and gives you one page to search them all by word, license, stars and safety flags.

The skill text is never copied or republished. A listing holds only metadata, and every listing has a "View source" link to the author's repository.

## What a listing holds

| Field | Meaning |
| --- | --- |
| `name` | `name` from the front matter (up to 80 characters) |
| `description` | `description` from the front matter, cut to 200 characters |
| `repo` | Repository, as `owner/name` |
| `path` | Path of the SKILL.md file in the repository |
| `branch` | Default branch |
| `url` | Link to the file on GitHub |
| `stars` | Repository stars when it was fetched |
| `license` | Repository license as an SPDX id, or `null` |
| `pushed_at` | Last push to the repository (date) |
| `fetched_at` | Date the crawler last read the file |
| `flags` | "Review before installing" signals, see below |
| `marketplace` | `true` when the repository has `.claude-plugin/marketplace.json` |

## Review flags

While reading a SKILL.md, the crawler looks for a few patterns in the text, then throws the text away:

- `pipe-to-shell`: a download piped into a shell, such as `curl ... | sh`
- `eval`: code run through `eval` or `new Function`
- `base64`: a long base64 blob, or base64 decoded straight into a command
- `rm-rf`: `rm -rf` or its variants
- `secrets`: credential files (`~/.ssh`, `~/.aws/credentials`, `printenv` and similar) read in a file that also sends data over the network

A flag means "read this part first". Many flagged skills are fine (an installer that uses `curl | sh`, a cleanup step with `rm -rf`). No flag does not mean a skill is safe: the checks are simple text patterns and only look at the SKILL.md, not at the scripts next to it.

## How the crawl works

1. GitHub code search returns at most 1,000 results per query and allows about 10 code search requests a minute. So the crawler searches `filename:SKILL.md size:LO..HI` and cuts every byte range with more than 1,000 hits into ten smaller ranges, depth first, until each range fits. A single byte size that still has more than 1,000 hits is searched again later with `path:` variants (`path:skills`, `path:.claude/skills` and others).
2. For each hit it sends one GraphQL request per 40 files. That request reads the repository facts (fork, archived, stars, license, last push, default branch, whether `.claude-plugin/marketplace.json` exists) and the SKILL.md text in one go.
3. It parses the front matter, keeps the name and description, computes the flags, and drops the text. Forks, archived repositories and files without a name and description are skipped, and their keys are remembered as short hashes so they are not read again.
4. It follows the rate limit headers: when code search is used up it waits for the reset time, and on a 403 or 429 (secondary limit) it waits for `Retry-After` or backs off from one minute up to five.
5. The queue of ranges still to search lives in `data/state.json`, so the next run carries on where the last one stopped. Results are deduplicated by repository and path, and a listing seen again after 7 days is refreshed.

It uses the GitHub CLI you are already signed in to (`gh api`). No token is read, printed or stored by the scripts.

## Branches and data files

The `main` branch holds the code, the tests, the crawl queue (`data/state.json`) and the exclude list (`data/exclude.json`). The listings themselves are kept locally in `data/listings.jsonl` (not in git), and the built site is published on the `gh-pages` branch. That branch is one commit that `scripts/deploy.sh` replaces on every update, so the daily data never piles up in the history.

The built site (`_site/`, published as `gh-pages`) holds:

- `data/meta.json`: counts, update date, licenses, flag counts and the list of search files
- `data/shards/0000.json`, `0001.json`, ...: the listings, 100 per file, most-starred first; a listing's id is its position in this order
- `data/cols.json`: stars, last push day, license index and flag bits for every listing, so filters and sorting work without loading the shards
- `data/search/<prefix>.json`: an inverted index, one file per two-letter token prefix; each word maps to the ids where it is in the name and the ids where it is elsewhere
- `index.html`, `sitemap.xml` and `llms.txt` with the current counts, plus the static files from `main`

A search loads `meta.json`, one small search file per word, and only the shards for the results on screen, so the page stays fast with 100,000+ listings.

Test fixtures are left out: SKILL.md files inside `test/`, `tests/`, `fixtures/`, `__fixtures__/`, `testdata/`, `__mocks__/` folders, and collections of deliberately malicious sample skills (`malicious_skills/`, `poisoned_skills/`, repositories named like `PoisonedSkills`). A skill whose own folder is named `test` is kept.

## Request removal

If you own a repository and want its skills out of the index, [open an issue](https://github.com/asimcreative/agent-skills-directory/issues/new?title=Remove+listing) with the repository URL. The repository (or your whole account, if you ask) is added to `data/exclude.json`. The build drops excluded listings and the crawler skips them from then on.

You can also stop a single skill from being listed by removing the `name` or `description` from its front matter, or by archiving the repository.

## Run it yourself

Needs Node 20 or newer, Git Bash or another POSIX shell, and the [GitHub CLI](https://cli.github.com/) signed in (`gh auth login`).

```sh
git clone https://github.com/asimcreative/agent-skills-directory.git
cd agent-skills-directory
npm test                                                 # works on a fresh clone: checks a build of a small test set
node scripts/crawl.mjs --max-requests 300 --minutes 30   # grow the index (data/listings.jsonl)
npm run build                                            # build the site into _site/
npx serve _site                                          # try it locally
npm run deploy                                           # build, check and force-push _site as gh-pages
```

On a fresh clone, `data/state.json` already holds the crawl queue but the listings are on `gh-pages`. `scripts/daily.sh` restores them from there before it crawls. To start a new index instead, delete `data/state.json`.

Crawler options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--max-requests N` | 300 | Code search requests this run |
| `--minutes N` | 30 | Stop and save after this many minutes |
| `--max-graphql N` | 1500 | GraphQL requests this run |
| `--refresh N` | 0 | First re-read the N listings fetched longest ago (drops deleted, archived or forked ones) |
| `--fresh` | off | Start with empty listings although `data/state.json` has earlier runs |
| `--quiet` | off | Print only the summary |

The crawler saves the listings and the state every 40 searches and when it ends, each file in one step (write, then rename). If the network drops it stops after a few failed searches and saves; hits it found but could not read are kept in `data/state.json` and read first next time.

## Daily update

`scripts/daily.sh` (or `npm run daily`) is made for a scheduled task. It restores the listings from `gh-pages` if they are missing, crawls for 55 minutes, builds, checks and deploys `gh-pages`, commits `data/state.json` on `main` as `chore: crawl state YYYY-MM-DD`, pushes `main`, and prints one summary line. Details go to `.daily/<date>.log`. A lock stops two runs at once. Nothing is pushed when there is no `origin` remote, and nothing is deployed when the build or the checks fail.

## License

The code is under the [MIT license](LICENSE). The listings are not: each skill, its name and its description belong to its author and stay under the license of its own repository. This project stores only metadata and links back to the source.

Made by [Muhammad Asim Saleem](https://www.asimsaleem.dev).
