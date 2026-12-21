# Clerk name comparison: whitespace

- When reporting Clerk coverage differences, compare names with each run of internal whitespace treated as one space on both sides. Preserve existing trimming and case-insensitive comparison. For example, `Example  Person` and `Example Person` match, regardless of which side has the extra space.
- A genuine difference, such as an additional word in `Example Middle Person`, is still reported. Reported mismatches retain the original local and Clerk field values.
- Leave email and phone comparison, missing-user and missing-value behavior, stored names, and all sync writes unchanged.
