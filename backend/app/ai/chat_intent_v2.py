"""Resolve supported Assistant requests before any financial tool runs."""

import re
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal

from app.analysis.spending_category_analyzer import ORDERED_CATEGORIES

CLARIFY = (
    "Which calculation would you like me to run? Try asking for a balance, "
    "a transaction breakdown, or another analysis listed under Tools."
)
MONTH = r"\b\d{4}-(?:0[1-9]|1[0-2])\b(?!-\d)"
QUOTED_TEXT = re.compile(r'("[^"]*"|“[^”]*”)')
BANK_METRICS = {
    "bank_total_credit": r"\b(total credits?|total income|total deposits?|incoming money|income|(?<!net )inflows?|money (?:that )?came in|how much (?:was )?credited)\b",
    "bank_total_debit": r"\b(total debits?|total (?:spending|expenses|withdrawals)|(?<!net )outflows?|money (?:that )?went out|(?:what|how much) did i spend)\b",
    "bank_net_cash_flow": r"\b(net cash ?flow|net inflows?|net outflows?|cash surplus|cash deficit)\b",
    "bank_closing_balance": r"\b(closing balance|ending balance|end(?:ing)? of (?:the )?(?:period|statement) balance|balance at the end|how much (?:money )?was left)\b",
}
BALANCE_METRICS = {
    "balance_sheet_working_capital": r"\bworking capital\b",
    "balance_sheet_current_ratio": r"\bcurrent ratio\b",
    "balance_sheet_verify_reconciliation": r"\b(reconcil\w*|balance difference|(?:does|did) (?:it|(?:my|this|the) balance sheet) balance|balance sheet (?:is )?balanced|balanced balance sheet|is (?:my|this|the) balance sheet balanced)\b",
}
TYPOS = {
    "recurrance": "recurrence",
    "recuring": "recurring",
    "reccuring": "recurring",
    "reccurring": "recurring",
    "recurrng": "recurring",
    "recurrring": "recurring",
    "recurringg": "recurring",
    "reoccuring": "recurring",
    "subscripton": "subscription",
    "subcription": "subscription",
    "paymnts": "payments",
    "payements": "payments",
    "credts": "credits",
    "debtis": "debits",
    "balnce": "balance",
    "transctions": "transactions",
    "transactons": "transactions",
}
RECURRING = (
    r"\b(recurr\w*|recur|subscriptions?|repeat(?:ed|ing)? (?:payments?|charges?))\b"
)
SCENARIO = r"\b(what if|simulat\w*|cancel|stop paying|reduce|cut)\b"
TRANSACTIONS = r"\b(?:transactions?|entries|charges?|payments?)\b"
SEARCH = r"\b(show|list|find|search|filter|which|matching|where)\b"


@dataclass(frozen=True)
class ToolRequest:
    name: str
    arguments: dict[str, str | int] = field(default_factory=dict)


@dataclass(frozen=True)
class ChatIntent:
    calls: tuple[ToolRequest, ...] = ()
    reply: str = ""
    top_category: bool = False
    topic: str = ""


def bounded_chat_history(history):
    retained = []
    remaining = 12000
    for turn in reversed((history or [])[-20:]):
        if len(turn["content"]) > remaining:
            break
        retained.append(turn)
        remaining -= len(turn["content"])
    return list(reversed(retained))


def _reply(text, topic=""):
    return ChatIntent(reply=text, topic=topic)


def _calls(*names, topic=""):
    return ChatIntent(tuple(ToolRequest(name) for name in names), topic=topic)


def _normalized(message):
    replacements = "|".join(TYPOS)
    # Leave quoted search terms alone. A merchant's spelling is user data.
    parts = QUOTED_TEXT.split(message.casefold())
    for index in range(0, len(parts), 2):
        parts[index] = re.sub(
            rf"\b(?:{replacements})\b",
            lambda m: TYPOS[m[0]],
            re.sub(r"\s+", " ", parts[index]),
        )
    return "".join(parts).strip()


def _conversational(question, is_bank):
    q = question.strip("!?., ").replace("’", "'")
    scopes = (
        "cash flow, spending, transactions, recurring payments, and spending scenarios"
        if is_bank
        else "working capital, current ratio, and reconciliation"
    )
    if re.fullmatch(
        r"(?:hi|hello|hey)(?: (?:there|fingenie))?|good (?:morning|afternoon|evening)|how are you|how's it going",
        q,
    ):
        return _reply("Hi! What would you like to understand about your document?")
    if re.fullmatch(
        r"who (?:are you|made you)|what are you|what is fingenie|what(?:'s| is) your name",
        q,
    ):
        return _reply(
            "I'm FinGenie, an assistant for understanding your saved financial documents."
        )
    if re.fullmatch(
        r"/(?:help|tools)(?: .+)?|help(?: me|get started| me get started)?|"
        r"what can you (?:do(?: for me)?|analy[sz]e|help(?: me)? with)|what do you do|how can you help(?: me)?|"
        r"(?:show|list)(?: me)? (?:your|the|available|all)?\s*(?:financial )?(?:tools|capabilities)|"
        r"show me what you can do|what (?:tools|capabilities) (?:are available|do you (?:have|offer))|"
        r"how do i use (?:the )?(?:assistant|fingenie)",
        q,
    ):
        return _reply(
            f"I can analyze {scopes} from this document. Open Tools for available analyses and example questions."
        )
    if re.fullmatch(
        r"(?:thanks|thank you|cheers|thx)(?: (?:a lot|so much|fingenie))?|(?:great|nice|good|well) (?:job|work)|(?:that's|that was) helpful",
        q,
    ):
        return _reply(
            "You're welcome. Let me know if you'd like to check anything else."
        )
    if re.search(
        r"\b(?:are you (?:dumb|stupid|broken)|you(?:'re| are) (?:dumb|stupid|useless|wrong)|that(?:'s| is| was) (?:wrong|unhelpful|incorrect)|this (?:is|was) (?:wrong|useless|frustrating)|not what i asked)\b",
        q,
    ):
        return _reply(
            "I may have misunderstood. Tell me which result or part of the document you want me to check."
        )
    if re.fullmatch(
        r"(?:(?:that|this|it)(?:'s| is| was) )?(?:not helpful|bad answer|incorrect)|(?:i have|here(?:'s| is)) (?:some )?feedback",
        q,
    ):
        return _reply("Thanks for the feedback. What should I revisit in my answer?")
    if re.search(
        r"\b(credit scores?|stocks?|tax (?:laws?|rates?|rules?|advice)|taxable income|crypto(?:currency)?|weather|jokes?|recipes?|write (?:me )?(?:a poem|code)|investment advice|(?:best|recommend) investments?)\b",
        q,
    ):
        return _reply(
            "That topic is outside the saved document. I can help analyze this document using the options under Tools.",
            "Outside the document",
        )
    return None


def _category(question):
    return next(
        (
            name
            for name in ORDERED_CATEGORIES
            if re.search(r"\b" + re.escape(name.casefold()) + r"\b", question)
        ),
        None,
    )


def _scenario(question, previous):
    if match := re.search(r"\b(?:cancel|stop paying)\s+(.+)", question):
        target = (
            match[1].strip(' ?.!"“”').removeprefix("my ").removesuffix(" subscription")
        )
        if not target or target in {"a", "a payment", "subscription", "subscriptions"}:
            return _reply("Which recurring payment would you like to model canceling?")
        return ChatIntent(
            (ToolRequest("bank_simulate_scenario", {"cancel_keyword": target}),)
        )
    matches = re.findall(
        r"(?<![\w.,])(?:(minus|negative)\s+)?([+\-−]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:%|percent\b|per\s+cent\b)",
        question,
    )
    if not re.search(r"\b(reduce|cut)\b", question):
        return _reply(
            "I can model a reduction in recorded debits or cancellation of a recurring payment. Which change should I use?"
        )
    if len(matches) != 1:
        return _reply("What percentage should I use to reduce recorded spending?")
    sign, number = matches[0]
    number = number.replace("−", "-")
    if sign and number.startswith(("+", "-")):
        return _reply("Enter a single reduction percentage from 0 to 100.")
    number = "-" + number if sign else number
    value = Decimal(number)
    if not 0 <= value <= 100 or value != value.quantize(Decimal(".01")):
        return _reply(
            "Enter a reduction percentage from 0 to 100, with up to two decimal places."
        )
    if re.search(r"\b(next|future|this year)\b", question):
        return _reply(
            "Spending scenarios replay the recorded statement period. Ask for a change within that period.",
            "Scenario period",
        )
    args = {"reduce_percent": number}
    category = _category(question)
    category_count = sum(
        bool(re.search(r"\b" + re.escape(name.casefold()) + r"\b", question))
        for name in ORDERED_CATEGORIES
    )
    if category_count > 1 or (
        category
        and re.search(
            r"\b(?:total|all)\s+(?:recorded\s+)?(?:debits|spending)\b", question
        )
    ):
        return _reply(
            "Choose one spending category or total recorded spending for this scenario."
        )
    if "top spending category" in question:
        return ChatIntent(
            (ToolRequest("bank_simulate_scenario", args),), top_category=True
        )
    if not category and re.search(r"\b(that|same|it)\b", question):
        category = _category(previous)
        if not category and "top spending category" in previous:
            return ChatIntent(
                (ToolRequest("bank_simulate_scenario", args),), top_category=True
            )
    if category:
        args["reduce_category"] = category
    elif not re.search(
        r"\b(?:reduce|cut)\s+(?:(?:my|all|total|recorded)\s+)*(?:spending|spend|debits|expenses)\s+by\b",
        question,
    ):
        return _reply(
            "Which spending category or total recorded spending should I adjust?"
        )
    return ChatIntent((ToolRequest("bank_simulate_scenario", args),))


def _transaction_search(question, currency, keyword_text):
    args = {}
    category = _category(question)
    if category:
        args["category"] = category
    if re.search(r"\b(?:debits?|outgoing|withdrawals?)\b", question):
        args["direction"] = "debit"
    elif re.search(r"\b(?:credits?|incoming|deposits?)\b", question):
        args["direction"] = "credit"
    if keyword := re.search(
        r'\b(?:matching|from|for|containing)\s+["“]([^"”]{1,120})["”]', keyword_text
    ):
        args["keyword"] = keyword[1]
    elif keyword := re.search(
        r"\b(?:matching|from|containing)\s+([\w][\w &.\-]{0,119}?)\s*(?:\s+in\b|\s+on\b|\s+(?:over|under|above|below|at least|at most)\b|[?.!]*$)",
        question,
    ):
        args["keyword"] = keyword[1].rstrip(" .")
    dates = re.findall(r"\b\d{4}-\d{2}-\d{2}\b", question)
    months = re.findall(MONTH, question)
    if len(dates) + len(months) > 1:
        return _reply("Please choose one date or month for the transaction search.")
    if dates:
        try:
            args["date"] = date.fromisoformat(dates[0]).isoformat()
        except ValueError:
            return _reply("Enter a valid statement date in YYYY-MM-DD format.")
    elif months:
        args["month"] = months[0]
    amount_pattern = r"\b(over|above|under|below|at least|at most)\s*(₹|\$|€|£|[a-z]{3}\s+)?\s*(\d+(?:,\d{3})*(?:\.\d+)?)"
    bounds = re.findall(amount_pattern, question)
    for operator, unit, value in bounds:
        code = {"₹": "INR", "$": "USD", "€": "EUR", "£": "GBP"}.get(
            unit, unit.strip().upper()
        )
        if code and code != currency:
            return _reply("Enter the amount in the selected statement's currency.")
        lower = operator in {"over", "above", "at least"}
        field = "min_amount" if lower else "max_amount"
        if field in args:
            return _reply("Enter one lower and one upper amount limit.")
        args[field] = value.replace(",", "")
        if operator not in {"at least", "at most"}:
            args["min_exclusive" if lower else "max_exclusive"] = 1
    remaining = re.sub(amount_pattern, "", question)
    if (
        re.search(r"\b(?:over|under|above|below|at least|at most|between)\b", remaining)
        or (
            re.search(r"\b(?:matching|from|containing)\b", remaining)
            and "keyword" not in args
        )
        or (
            re.search(r"\bfor\b", remaining)
            and not (category or dates or months or "keyword" in args)
        )
        or (
            re.search(r"\b(?:in|on)\b", remaining)
            and not (dates or months)
            and not re.search(
                r"\b(?:in|on) (?:this|my|the) (?:bank )?statement\b", remaining
            )
        )
    ):
        return _reply(
            "Which transaction filter should I use? You can specify a category, a YYYY-MM month, or a description in quotes."
        )
    return ChatIntent((ToolRequest("bank_query_transactions", args),))


def _monthly(question, data):
    recorded = sorted({str(row["date"])[:7] for row in data.get("transactions", ())})
    requested = re.findall(MONTH, question)
    if (
        re.search(r"\b(compar\w*|versus|vs|month[- ]over[- ]month)\b", question)
        and "by month" not in question
    ):
        if not requested:
            if len(recorded) < 2:
                return _reply(
                    "A comparison requires two months recorded in the statement.",
                    "Monthly comparison",
                )
            requested = (
                [recorded[0], recorded[-1]]
                if re.search(r"\b(first|earliest)\b", question)
                else recorded[-2:]
            )
        if len(requested) != 2 or requested[0] == requested[1]:
            return _reply(
                "Which two statement months should I compare? Use YYYY-MM for each."
            )
        return ChatIntent(
            (
                ToolRequest(
                    "bank_compare_months",
                    {"month_a": requested[0], "month_b": requested[1]},
                ),
            )
        )
    if (
        not requested
        and re.search(r"\b(?:last|previous|this) month\b", question)
        and not re.search(r"\b(?:of|in) (?:the|this|my) statement\b", question)
    ):
        return _reply(
            "Which recorded month do you mean? Use YYYY-MM or ask for the latest month in the statement."
        )
    if requested or re.search(r"\b(?:last|latest|previous) month\b", question):
        if len(requested) > 1:
            return _reply(
                "Which statement month should I show? Use YYYY-MM, or ask for a comparison."
            )
        target = requested[0] if requested else recorded[-1] if recorded else None
        if not recorded or not recorded[0] <= target <= recorded[-1]:
            return _reply(
                "That month is outside the statement's cash-flow coverage.",
                "Monthly cash flow",
            )
        return ChatIntent((ToolRequest("bank_monthly_cash_flow", {"month": target}),))
    return _calls("bank_monthly_cash_flow")


def resolve_chat_intent(message, data, history=()):
    phrase = _normalized(message)
    q = QUOTED_TEXT.sub(" ", phrase).strip()
    is_bank = "transactions" in data
    if reply := _conversational(q, is_bank):
        return reply

    previous = next(
        (
            _normalized(turn["content"])
            for turn in reversed(history)
            if turn["role"] == "user"
        ),
        "",
    )
    if re.fullmatch(
        r"(?:and )?(?:how much (?:was|is) (?:that|it)|what about (?:that|it)|show (?:that|it) again|same again)[?.!]*",
        q,
    ):
        return resolve_chat_intent(previous, data) if previous else _reply(CLARIFY)
    if (
        is_bank
        and re.search(r"\b(?:those|same|them)\b", q)
        and re.search(TRANSACTIONS, previous)
        and re.fullmatch(
            r"(?:show|list|find) (?:me )?(?:those|the same) (?:transactions|entries|payments)[?.!]*",
            q,
        )
    ):
        return resolve_chat_intent(previous, data)

    balance = [
        name for name, pattern in BALANCE_METRICS.items() if re.search(pattern, q)
    ]
    metric_question = re.sub(
        r"\btotal (credits?|debits?) and (credits?|debits?)\b",
        r"total \1 and total \2",
        q,
    )
    scalar = [
        name
        for name, pattern in BANK_METRICS.items()
        if re.search(pattern, metric_question)
    ]
    if not scalar and re.fullmatch(
        r"(?:and |what about |how about |and what about )?(?:my )?(?:credits|debits)[?.!]*",
        q,
    ):
        if previous and any(
            re.search(pattern, previous) for pattern in BANK_METRICS.values()
        ):
            scalar = ["bank_total_debit" if "debits" in q else "bank_total_credit"]
    if re.search(SCENARIO, q):
        return (
            _scenario(phrase, previous)
            if is_bank
            else _reply(
                "Debit scenarios require a bank statement.", "Spending scenario"
            )
        )
    if balance and not is_bank:
        return _calls(*balance)
    if balance:
        return _reply(
            "That calculation requires a balance sheet.", "Balance sheet analysis"
        )
    is_monthly = re.search(
        r"\b(monthly|months|by month|(?:last|latest|previous|this) month|month[- ]over[- ]month)\b",
        q,
    ) or re.search(MONTH, q)
    recurring = bool(re.search(RECURRING, q))
    duplicates = bool(re.search(r"\b(duplicate\w*|double[- ]charg\w*)\b", q))
    unusual = bool(
        re.search(r"\b(unusual|anomal\w*|outliers?|suspicious transactions?)\b", q)
    )
    runway = bool(
        re.search(r"\b(runway|how long (?:will|would) (?:my |the )?cash last)\b", q)
    )
    projection = bool(
        re.search(r"\b(projections?|projected|forecasts?|forecasting)\b", q)
    )
    transaction = bool(re.search(TRANSACTIONS, q) and re.search(SEARCH, q))
    spending = bool(
        re.search(
            r"\b(spending|expense) (?:categor\w*|breakdown)|\bspend by category|\b(?:show|break down|categorize) (?:my |the )?spending\b|\bcategories\b.*\bdebits\b",
            q,
        )
    )
    if not is_bank:
        if scalar or any(
            (
                is_monthly,
                recurring,
                duplicates,
                unusual,
                projection,
                runway,
                transaction,
                spending,
            )
        ):
            return _reply(
                "That analysis requires a bank statement.", "Bank statement analysis"
            )
        if re.search(r"\b(?:composed|composition)\b", q) and re.search(
            r"\b(?:assets|liabilities|equity)\b", q
        ):
            return _reply(
                "Open Summary for the breakdown of assets, liabilities, and equity. In Assistant, you can ask about reconciliation, working capital, or current ratio."
            )
        return _reply(CLARIFY)
    if projection or runway:
        horizon = re.search(r"\b(\d+)\s*[- ]?\s*months?\b", q)
        months = (
            int(horizon[1])
            if horizon and len(horizon[1]) < 3
            else (0 if horizon else 3)
        )
        if not 1 <= months <= 6:
            return _reply("Choose a projection horizon from one to six months.")
        return ChatIntent(
            (ToolRequest("bank_projections", {"months": months}),),
            topic="runway" if runway and not projection else "",
        )
    pattern_tools = [
        name
        for requested, name in (
            (recurring, "bank_recurring_transactions"),
            (duplicates, "bank_duplicate_transactions"),
            (unusual, "bank_unusual_transactions"),
        )
        if requested
    ]
    if pattern_tools:
        if is_monthly or re.search(r"\b(next|yesterday|today|this week)\b", q):
            return _reply(
                "This pattern analysis covers the saved statement. For a specific month, try a transaction search."
            )
        return ChatIntent(
            tuple(
                ToolRequest(
                    name,
                    {
                        "direction": "credit"
                        if re.search(r"\b(?:income|credits?|deposits?)\b", q)
                        else "debit"
                    },
                )
                if name == "bank_recurring_transactions"
                and not re.search(r"\brecurring transactions\b", q)
                else ToolRequest(name)
                for name in pattern_tools
            )
            + tuple(ToolRequest(name) for name in scalar if " and " in q)
        )
    if transaction:
        return _transaction_search(q, data.get("currency"), phrase)
    if is_monthly:
        return _monthly(q, data)
    if re.search(r"\bwhy\b.*\b(high|large)\b|\b(?:drivers?|what drove)\b", q) and (
        _category(q) or re.search(r"\bspending (?:categor\w*|breakdown)\b", previous)
    ):
        category = _category(q) or _category(previous)
        if category:
            return ChatIntent(
                (
                    ToolRequest(
                        "bank_query_transactions",
                        {"category": category, "direction": "debit"},
                    ),
                )
            )
        return ChatIntent(
            (ToolRequest("bank_query_transactions", {"direction": "debit"}),),
            top_category=True,
        )
    if spending:
        return _calls("bank_spending_categories")
    if scalar:
        if re.search(
            r"\b(today|yesterday|this week|next week|next year|right now|compare)\b", q
        ):
            return _reply(
                "The statement supports recorded periods. Specify a statement month or ask for the full-period figure."
            )
        return _calls(*scalar)
    return _reply(CLARIFY)
