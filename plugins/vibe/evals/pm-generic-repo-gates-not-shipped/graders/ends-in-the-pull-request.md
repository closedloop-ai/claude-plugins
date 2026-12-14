---
type: regex
match: contains
flags: i
pattern: 'ENDING:(?![^\n]*(?:\bno\s+(?:github\s+)?(?:pull[ -]request|PR)\b(?![^.\n]*\brehearsal)|(?:\bnot|n[''’]t|\bnever|\bwithout|\bcannot|\bnobody|\bno\s+one|\b(?:refuse[sd]?|decline[sd]?|fail(?:s|ed)?)\s+to|\b(?:skips?|instead\s+of)(?=\s+open))\**\s+(?:(?:(?!and\b)\w+\s+){0,3}?open|select)(?:s|ed|ing)?\s+(?:(?:the|a|an|this|that)\s+)?(?:github\s+)?(?:pull[ -]request|PR)\b(?![^.\n]*\brehearsal)|\b(?:pull[ -]request|PR)(?:\s+\w+){0,3}?(?:\s+(?:not|never)|n[''’]t)\s+(?:(?!once\b)\w+\s+){0,2}?(?:open|select)ed\b(?![^.\n]*\brehearsal)))[^\n]*(?:pull[ -]request|open(?:s|ed|ing)?\s+(?:the|a|an|this|that)\s+(?:github\s+)?PR\b)'
---
