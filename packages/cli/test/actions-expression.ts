import { data, Evaluator, Lexer, Parser } from '@actions/expressions'

/** Evaluate workflow expressions with the event and job outputs under test. */
export function evaluate(source: string, context: Record<string, unknown>, cancelled = false): string {
  const functions = ['always', 'cancelled'].map((name) => ({
    name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(name === 'always' || cancelled),
  }))
  const expression = source.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
  const ast = new Parser(new Lexer(expression).lex().tokens, Object.keys(context), functions).parse()
  const values = JSON.parse(JSON.stringify(context), data.reviver) as data.Dictionary
  return new Evaluator(ast, values, new Map(functions.map((fn) => [fn.name, fn]))).evaluate().coerceString()
}
