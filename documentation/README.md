# PV Station Documentation

| Folder | Contents |
| --- | --- |
| [`product/`](product/) | What we build and why: [`PRD.md`](product/PRD.md) (current phase requirements, non-goals, success criteria). |
| [`architecture/`](architecture/) | How the system is structured: [`ARCHITECTURE.md`](architecture/ARCHITECTURE.md) (directory map, module boundaries, data models, contracts). |
| [`engineering/`](engineering/) | How to build and verify it: [`TECH_STACK.md`](engineering/TECH_STACK.md) (stack, versions, canonical commands). |
| [`design/`](design/) | How it looks and feels: [`AESTHETICS.md`](design/AESTHETICS.md) (visual language, tokens, component specs) and [`references/`](design/references/) (mood images). |

Conventions:
- One topic per file; filenames in `UPPER_SNAKE.md` for canonical specs, `kebab-case` for supporting files and assets.
- New documents go into the folder that matches their topic. Add a folder (for example `decisions/` for architecture decision records, `guides/` for how-tos) only when its first document exists, and list it in this table.
- Specs change through pull requests together with the code they describe.
