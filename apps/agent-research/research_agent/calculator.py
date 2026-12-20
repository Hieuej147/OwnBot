import ast
from math import isfinite
import operator
import statistics

from .config import ResearchError


def _bounded(value):
    if type(value) not in (float, int) or abs(value) > 1e100 or not isfinite(value):
        raise ResearchError("Number exceeds the supported range.")
    return value


def calculate(expression: str) -> dict:
    if len(expression) > 256:
        raise ResearchError("Use an arithmetic expression of at most 256 characters.")
    binary = {
        ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
        ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod,
        ast.Pow: operator.pow,
    }
    unary = {ast.UAdd: operator.pos, ast.USub: operator.neg}

    def evaluate(node, depth=0):
        if depth > 16:
            raise ResearchError("The arithmetic expression is nested too deeply.")
        if isinstance(node, ast.Constant):
            return _bounded(node.value)
        if isinstance(node, ast.UnaryOp) and type(node.op) in unary:
            return _bounded(unary[type(node.op)](evaluate(node.operand, depth + 1)))
        if isinstance(node, ast.BinOp) and type(node.op) in binary:
            left, right = evaluate(node.left, depth + 1), evaluate(node.right, depth + 1)
            if isinstance(node.op, ast.Pow) and abs(right) > 100:
                raise ResearchError("Use an exponent between -100 and 100.")
            return _bounded(binary[type(node.op)](left, right))
        raise ResearchError("Only numeric literals and arithmetic operators are supported.")

    try:
        return {"value": evaluate(ast.parse(expression.strip(), mode="eval").body)}
    except (SyntaxError, ValueError, ArithmeticError):
        raise ResearchError("The arithmetic expression is invalid or outside the supported range.") from None


def summarize_numbers(numbers: list[float]) -> dict:
    if not 1 <= len(numbers) <= 1000:
        raise ResearchError("Supply between 1 and 1,000 numbers.")
    values = [_bounded(number) for number in numbers]
    return {
        "count": len(values), "sum": sum(values), "mean": statistics.mean(values),
        "median": statistics.median(values), "minimum": min(values), "maximum": max(values),
        "population_standard_deviation": statistics.pstdev(values),
    }
