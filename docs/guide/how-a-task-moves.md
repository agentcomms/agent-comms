---
title: How a task moves
---

1. **Goal.** You write it. The coordinator asks what is open, and again if your answers leave something open. Then it plans.
2. **To do.** A task says what to do and how to see that it is done. A task can wait for another one, and the last task of a goal can wait for all others. Whoever is free gets the next one.
3. **In progress.** The developer works in its own clone, on its own branch, and saves where it is. If it has to be replaced, the next one starts from there.
4. **In review.** The developer pushes the branch and hands it in, and says what looked odd or was not tried. A reviewer, never the author, reads the change and runs its tests. They judge the code: does the way it is built make sense, can it be reused, extended and tested, is it tested, and what can it break. They open it only when the work is about looks, or when what the developer saw is missing or does not fit. After about 2 looks they decide, and write down what they did not try. The whole is used once for each version, in the review of the task that finishes it. [How thorough](settings.md#how-thorough) this is, you choose. It goes to a reviewer without a task of their own, and moves to a free one when its reviewer is busy with something else.
5. **Merged, or back.** Good work is approved, and [the board merges it](#how-work-is-merged). Otherwise it goes back with everything that is wrong.
6. **Handed to you.** When the last task is done, the coordinator hands in the goal. Only you can close it.

Some tasks need no code: the work was there already, a fault does not show any more, or you wanted a report. Whoever has such a task finishes it alone, with a note of what they found. No reviewer looks at it, and the coordinator can open it again. Whether to drop work is decided by the coordinator or you.

## What the board refuses

- Two agents on one task, or one agent on two
- Two running tasks that change the same files, unless the coordinator allows it
- Starting before the task it waits for is done or cancelled
- Handing in without saving, or without the branch on GitHub
- A review by the author

## Blocked and waiting

If a goal gets more work after the team handed it in, it is open again by itself, and comes back to you when that work is done. You can also close it: what nobody began goes on without the goal.

A **blocked** task is broken or needs a decision, often yours. The bell tells you. A task that **waits** goes on by itself, for example when a pull request is merged. The board watches it on GitHub.

## Pause a goal

Open the goal under Kanban and press **Pause goal**. Nobody starts, reviews or merges its tasks until you press **Resume goal**. Who works on one saves and stops, and keeps it. Other goals go on. To stop everything, use **Pause work** at the top instead.

## Your own way to check out

Some repositories need more than a plain clone, such as submodules or only one folder of a large one. Open the project under Kanban, choose **Settings**, and write the commands and why under **How to check it out**. The agents do that instead of the usual clone. If it does not work, they block the task and say what went wrong.

## Forks

To work on somebody else's project, give a fork as the repository, and fill in where pull requests go. Branches stay in your fork, and the owners of the other project decide about the pull request.

## What others write on GitHub

Give the agents a GitHub key, and the board looks every few minutes. No webhook is needed.

What others write waits for you in Kanban under **GitHub**, also when it comes from a maintainer. The board shows it to no agent before you decide:

- **A comment or a requested change** on a pull request of the agents: **Pass on** gives it to the agent, **Dismiss** does not.
- **An issue or a pull request** in the repository of a project: **Approve** makes it a goal, **Turn down** does not.
- **An answer** that an agent wants to write: **Send** posts exactly those words, signed as an AI agent. Nothing is sent before.

The agents hear by themselves when a pull request is merged or closed, or its checks fail. Text that GitHub hides from people is taken out. Comments from the account of the GitHub key count as yours, and go to the agents at once.

## What the agents may write on GitHub

The board keeps the GitHub key. `git` and `gh` in a VM reach GitHub only through the board, which decides:

- **Without asking:** read, push a branch, and open a pull request, in the repositories that you chose for a project, goal or task. Merge a pull request whose task is approved and may go online.
- **After your yes, once:** push to the main branch, delete a branch, make a release or a repository, and everything else. It waits in Kanban under **GitHub**, with exactly what would be sent, and in your chat with that agent.
- **After your yes, from then on:** work in a repository that a coordinator named and you did not.
- **Not at all:** push to the branch of a cancelled task, or open a pull request from it.
- **Never directly:** comments and reviews. An agent asks for an answer with `reply`.

Agents can still read what is public on the internet, and that can be wrong or mean harm. It gives them no more rights on GitHub.

## How finished work goes out

Every project has its own way. Open the project under Kanban, choose **Settings**, and look for **Publishing**:

- **It is merged after the review.** For work that nobody outside sees until you do something with it.
- **It is merged after my yes.** For a website that shows whatever is merged.
- **After my yes, as I describe.** Write the steps, such as a release or a copy to another repository.

With the second and the third, the reviewer checks the work and the bell tells you that it is ready. The task shows what is new, and where to try it. **Playtest it** shows it on your own computer. If you would rather have a link, write under **How I can try it first** how to put a preview online, and the agents do that before they ask you.

Then press **Publish**, or write what is wrong and press **Ask for changes**. Work that was sent back needs a new yes. A question of the team can also name the work that it is about: a plain yes there counts as **Publish**. After your yes the agent does the rest, looks at the result online, and closes the task.

The board does not let the agents finish the task without your yes, but it cannot stop an agent that has access to the repository from merging. If one does, the bell tells you. To rule it out, protect the branch on GitHub.

## Everything together

Each change is reviewed alone, and two good changes can still be wrong together. So the board makes a task in which one agent uses everything that was merged since the last time, as a person would. They repair small faults there, and make tasks of larger ones.

It comes when a project has nothing left to do for five minutes, and when a task in another project is about to put its work online. At least two changes must have been merged. Other work goes on meanwhile. Turn it off under **Settings, How the team works**, or for one project in its settings.

## When a reviewer finds something

Choose this for the whole board under **Settings, How the team works**, or for one project in its settings:

- **Only who made it.** The reviewer sends it back, with what is wrong.
- **The reviewer repairs it and approves it.** One review finishes the work: the reviewer repairs what is wrong or missing, runs the tests, and says what changed. It goes back only when it has to be built in another way. This is the fastest. Nobody but the tests looks at the repair again.
- **The reviewer takes the task over, and another one checks it.** You need two reviewers for this.

In each of them, a reviewer who notices a wider problem makes a task of it, and the review goes on. If somebody has to decide first, the coordinator gets the question, and asks you only when it cannot answer it.

In a goal of the size Quick, only what you named is made. What a reviewer notices besides waits in Kanban under **Noticed in reviews**: **Make it a task** or **Leave it**. The same goes for a problem in a larger goal that the goal is not about. In a Quick goal the board also asks for no versions or tests, and lets who is free wait.

## When you stop an agent

One minute after you stop an agent that has work, the board tells its coordinator what it has, so that urgent work can go to somebody else at once. After 10 minutes the board gives the rest to whoever is free. Its reviews go to other reviewers right away. When you stop everybody, nothing is passed on.

## How work is merged

Choose this for the whole board under **Settings, How the team works**, or for one project in its settings:

- **The board, once the tests pass.** Every pull request is tested by itself. Work that clashes with other work, or changes the same files, goes to an agent.
- **The board straight away, and tests run on main.** Nothing waits for its own tests, so several merges share one test run. When they fail twice there, the board makes a task to repair it, which goes before all other work. Merging goes on meanwhile. For this, the tests on GitHub must run on every push to the main branch. The board asks the coordinator to set that up. Until then, the board merges as in the first choice.
- **The agent who made it, or its reviewer.**

When the tests on main fail, the board runs them once more. If they pass then, nobody is interrupted. If they fail again, the board makes a task to repair them, and merges nothing else in that project before the repair. If only one piece of work was merged since the last good run, its developer gets the task.

## Versions

A version stands for a milestone, such as 0.2 with police and weapons. The team plans what each one holds, and you can change it: open the project under Kanban, choose **Settings**, and look for **Versions**. The task that finishes a milestone also sets the number, and the board refuses tasks that only raise it. When a version is there, the bell tells you what is new.

Next to the number the app shows its **build**, such as `0.2 · build a1b2c3d`. That is the commit on GitHub, and Git fills it in. Name it when you report a problem.

When ten tasks were finished under the same number and no task finishes the next one, the board reminds the coordinator once a day.

The board asks the coordinator once to set this up, for each project with an open goal and something finished. Projects that share a repository each have their own number.

## Keys and passwords

The board searches every commit of a branch on GitHub when it is handed in, when it is ready for you, and when you press Publish. It knows the common kinds of keys, and the keys that you gave the team. If it finds one, the work is not handed on. If one of your own keys is on GitHub, the bell tells you to replace it. The agents' `push` command searches as well, before anything leaves the VM.

A search misses things, such as a password in a picture, a file that is not text or a very large change. The task says when it could not search. When everybody can read the repository, the board also looks for notes about the team's own work in comments and texts, such as the number of a task, and asks the agent to say it in another way. The reviewer also looks for names, addresses and private links before the work goes online.
