This is a development tool. It's not mean to be run in production.
It's crucial for this project to keep it simple. We don't want to introduce a lot of dependencies, and we don't want to write a lot of code. When you need to decide whether a bug fix or improvement is worth, balance carefully the amount of code added vs. the likelihood and damage of such bug. We shouldn't fix everything, and we shouldn't allow maximum flexibility. We should be the smallest tool that brings the biggest impact for the majority of developers. Everything else doesn't belong here.

Releases: after the Release workflow publishes to npm, offer to write the changelog and create the GitHub release manually. The workflow does not create release notes.
