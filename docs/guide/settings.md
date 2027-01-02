---
title: Which setting counts
---

Some things can be set in more than one place. **The closer choice goes first:** what you choose for one agent goes before its role, and what you choose for one project goes before every project.

| What | First | Then | Then |
|---|---|---|---|
| How the team works | The project | Every project | |
| What an agent may do | The agent | Its model | Its role |
| Program, model and effort | The agent | Its role | |
| Keys | The agent | Its role | Everyone |

There are two exceptions:

- **A GitHub key by repository** goes before every other key. So the same key is used there, whoever does the work.
- **Only I change its role**, in the settings of an agent, goes before what the project says.

## How the team works

**Settings, How the team works** holds these, and names the projects that have another choice. The page of a project shows the same ones in the same order, and says when a choice is only for that project.

- **Who may change code in review**: see [When a reviewer finds something](how-a-task-moves.md#when-a-reviewer-finds-something).
- **How work is merged**: by the board or by an agent, and when the tests run.
- **Try everything together**: see [Everything together](how-a-task-moves.md#everything-together).
- **Who may change roles**: see [The team](the-team.md).
- **How thorough**: see below.

### How thorough

Choose **Quick**, **Normal**, **Thorough** or **As thorough as possible, without limits**. Thorough finds more, takes longer and uses more of your plans. Each choice fills in the parts below, and **Choose each part** lets you change any of them:

| Part | Normal | Other choices |
|---|---|---|
| What a reviewer opens and uses | Only work about looks, or when the pictures do not fit | What can be seen, heard or felt, everything that changed, or nothing |
| Tests in a review | Those of what changed | All of the project |
| Looks in a review | About 2, and 5 for 3D work | 5, 10, 20, no limit |
| What a reviewer repairs | What takes up to 10 minutes | 30 minutes, everything |
| Use the whole in a review | Once for each version, and at the end of a goal | In every review, never |
| A developer says what it saw | Always | Only if it wants to |
| Looks before work is handed in | About 15 | 5, 30, no limit |
| Test scripts for one task | About 4 | 2, 10, no limit |
| Remind an agent to finish | After 20 minutes | 10, 40, 60, never |
| A different model reviews | When possible | Always, or it makes no difference |

The reminder comes with the answer of a board command. An agent that runs none for 15 minutes is interrupted to hear it, and then goes on.

A new choice counts from the next task or review. The change is always read and its tests always run.

When something goes online is no rule of the team. You choose it in each project, under **Publishing**.
