/** Pending questions share the existing text banner, with each question's own source conversation. */
import type { TicketPageView } from '../api.ts'
import { usePanel } from '../provider.tsx'
import { valueLabel } from '../text.ts'
import { ActionLink, MarkdownLite, Section } from '../widgets.tsx'

export function TicketQuestions({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const questions = ticket.attentions ?? (ticket.attention ? [ticket.attention] : [])
  if (!questions.length) return null
  return <Section title={t('attentionTitle')} count={questions.length}>
    <div className="dt-plain-list">{questions.map((question, index) => <div className="dt-banner" key={question.id}>
      <span className="dt-banner-label">{questions.length > 1 ? t('attentionNumber', { number: index + 1 })
        : t('attentionPrefix')}</span><MarkdownLite text={question.question} />
      {!!question.options?.length && <ul className="dt-plain-list" aria-label={t('attentionOptions')}>
        {question.options.map(option => <li key={option.id}><span className="dt-mono">{option.id}</span>{t('labelSeparator')}{option.label}</li>)}
      </ul>}
      {question.reply && <div className="dt-banner-actions">
        <ActionLink href={question.reply.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source', question.reply.source) })}</ActionLink>
      </div>}
    </div>)}</div>
  </Section>
}
