# Migrations

Numbered, forward-only `.sql` files, applied in name order by `npm run migrate`
(see `src/migrate.ts`). Name new files with the next number, e.g.
`0004_add_something.sql`. Never edit a file that has been applied anywhere:
write a new one. See the README's "Migrations" section for the
backward-compatibility rule.
