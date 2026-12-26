import type { Metadata } from "next"
import PublicLayout from "@/components/layouts/PublicLayout"
import { SpecialSalsaClassConfirmation } from "@/components/front/special-salsa-class/SpecialSalsaClassConfirmation"
import { resolveSpecialClassConfirmation } from "@/lib/checkout/special-class-confirmation"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

export const metadata: Metadata = {
  title: `${SALSA_MUSICALIDAD.displayTitle} Confirmation | PLI`,
  robots: { index: false, follow: false },
}

export default async function SalsaMusicalidadConfirmationPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const sessionId = typeof params?.session_id === "string" ? params.session_id : undefined
  const { state } = await resolveSpecialClassConfirmation(sessionId, SALSA_MUSICALIDAD)

  return (
    <PublicLayout headerVariant="compact" floatingChrome="hidden">
      <SpecialSalsaClassConfirmation state={state} event={SALSA_MUSICALIDAD} />
    </PublicLayout>
  )
}
