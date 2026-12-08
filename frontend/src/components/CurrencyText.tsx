import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { localeForLanguage } from '../i18n/formatters'

export function CurrencyText({ value }: { value: string }) {
  const { i18n } = useTranslation()
  // Keep the sign and currency next to the first or last group in the existing localized string.
  const groupBoundary = localeForLanguage(i18n.language) === 'fr-FR' ? /(?<=[\u202f\u00a0])(?=\d)/u : /(?<=,)(?=\d)/u
  const groups = value.split(groupBoundary)
  const lastGroup = groups.at(-1)!
  const fraction = /^(.+[.,])(\d{5,})(.*)$/u.exec(lastGroup)

  // Long exact fractions may wrap between runs of digits, with the decimal separator attached to the integer.
  if (fraction) {
    const [, integer, digits, suffix] = fraction
    const runs = digits.match(/\d{1,4}/gu)!
    runs[0] = integer + runs[0]
    runs[runs.length - 1] += suffix
    groups.splice(groups.length - 1, 1, ...runs)
  }

  return groups.map((group, index) => <Fragment key={index}>{index > 0 && <wbr />}{group}</Fragment>)
}
