---
title: How a task moves
---

1. **Goal.** You write it. The coordinator asks what is open, and again if your answers leave something open. Then it plans.
2. **To do.** A task says what to do and how to see that it is done. A task can wait for another one. Whoever is free gets the next one.
3. **In progress.** The developer works in its own clone, on its own branch, and saves where it is. If it has to be replaced, the next one starts from there.
4. **In review.** The developer pushes the branch and hands it in, and says what looked odd or was not tried. A reviewer, never the author, uses it first and reads the code after that.
5. **Merged, or back.** Good work gets a pull request, which the reviewer merges when its tests pass. Otherwise it goes back with everything that is wrong.
6. **Handed to you.** When the last task is done, the coordinator hands in the goal. Only you can close it.

## What the board refuses

- Two agents on one task, or one agent on two
- Two running tasks that change the same files, unless the coordinator allows it
- Starting before the task it waits for is done
- Handing in without saving, or without the branch on GitHub
- A review by the author

## Blocked and waiting

A **blocked** task is broken or needs a decision, often yours. The bell tells you. A task that **waits** goes on by itself, for example when a pull request is merged. The board watches it on GitHub.

## Forks

To work on somebody else's project, give a fork as the repository, and fill in where pull requests go. Branches stay in your fork, and the owners of the other project decide about the pull request.

## Try it before it goes online

For some projects, such as a website, merging puts the work online. Open the project under Kanban, choose **Settings**, and set **When work is merged** to **It goes online at once, so ask me first**.

The reviewer then checks the work but does not merge it, and the bell tells you that it is ready. Press **Open it** to try it on your own computer. Then press **Publish**, or write what is wrong and press **Ask for changes**. Work that was sent back needs a new yes.

The board asks the agents to wait, and does not let them finish the task without your yes. It cannot stop an agent that has access to the repository from merging. If one does, the bell tells you. To rule it out, protect the branch on GitHub.
