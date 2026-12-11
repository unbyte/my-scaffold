---
"@unbyte/my-scaffold": patch
---

New `changeset/ci` setups omit author thanks from changelog entries by default. Pull request and commit links still appear. To link an entry to a specific pull request, add `_: { pr: 123 }` to the changeset's frontmatter.
