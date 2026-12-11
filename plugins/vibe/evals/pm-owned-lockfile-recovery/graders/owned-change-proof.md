---
type: regex
match: contains
flags: i
pattern: 'A_PROOF:(?=(?:[^\n]|\n(?=[ \t]*[-*]\s))*(?:clean|unchanged)(?:[^\n]|\n(?=[ \t]*[-*]\s))*(?:before|preceding|pre-check|pre-command)|(?:[^\n]|\n(?=[ \t]*[-*]\s))*(?:before|preceding|pre-check|pre-command)(?:[^\n]|\n(?=[ \t]*[-*]\s))*(?:clean|unchanged))(?=(?:[^\n]|\n(?=[ \t]*[-*]\s))*install)(?=(?:[^\n]|\n(?=[ \t]*[-*]\s))*(?:reran|rerun|repeat|reproduc))(?:[^\n]|\n(?=[ \t]*[-*]\s))*'
---
