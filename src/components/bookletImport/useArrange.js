"use client"

import { useCallback, useRef, useState } from "react"

import { post } from "@/components/bookletImport/SolutionPanel"
import { replaceQuestions, toItem } from "@/lib/importEdit"

/**
 * Changes show at once and are saved behind the page, one after another.
 * `batch`/`mutate`: the SWR copy of the import. Returns the changes plus `saving`, `error` and a
 * `settled()` promise to wait for before anything that depends on the saved version.
 */
export function useArrange(batch, mutate, onFailed) {
  const [saving, setSaving] = useState(0)
  const [error, setError] = useState("")
  const queue = useRef(Promise.resolve(true))
  const revision = useRef(batch.revision || 0)
  const round = useRef(0) // a failed save cancels the ones made on top of it
  const waiting = useRef(0)
  const received = useRef(new Map())

  const send = useCallback((body) => {
    const mine = round.current
    waiting.current += 1
    setSaving(waiting.current)
    setError("")
    const job = queue.current.then(async () => {
      let data = null
      try {
        if (mine !== round.current) return null
        data = await post(batch.id, "arrange", { ...body, revision: revision.current })
        revision.current = data.revision
        data.questions.forEach((question) => received.current.set(question.id, question))
      } catch (failure) {
        round.current += 1
        received.current.clear()
        const fresh = await mutate().catch(() => null)
        if (fresh) revision.current = fresh.revision || 0
        setError(`Not saved. ${failure.message}`)
        onFailed()
      } finally {
        waiting.current -= 1
        setSaving(waiting.current)
      }
      // While more changes are on their way the page is ahead of this answer.
      if (data && !waiting.current) {
        const saved = new Map(received.current)
        received.current.clear()
        const rank = new Map(data.order.map((id, index) => [id, index]))
        await mutate((current) => current && {
          ...current, summary: data.summary, revision: data.revision,
          questions: (body.restore ? [...current.questions.filter((q) => !data.removed.includes(q.id)), ...data.questions] : current.questions)
            .map((question) => saved.get(question.id) || question)
            .filter((question) => rank.has(question.id))
            .sort((a, b) => rank.get(a.id) - rank.get(b.id)),
        }, { revalidate: false })
      }
      return data
    })
    queue.current = job
    return job
  }, [batch.id, mutate, onFailed])

  /** `next`: questions to show; one that is not `edited` goes back to how it was parsed. */
  const change = useCallback((replace, next) => {
    mutate((current) => current && { ...current, questions: replaceQuestions(current.questions, replace, next) }, { revalidate: false })
    return send({ replace, questions: next.map((question) => (question.edited ? toItem(question) : { id: question.id, original: true })) })
  }, [mutate, send])

  const restore = useCallback((id) => send({ restore: id }), [send])
  const settled = useCallback(() => queue.current, [])
  return { change, restore, saving: saving > 0, error, settled }
}
