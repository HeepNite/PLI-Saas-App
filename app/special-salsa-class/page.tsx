import type { Metadata } from "next"
import { SpecialSalsaClassExperience, type SpecialSalsaClassSearchParams } from "@/components/front/special-salsa-class/SpecialSalsaClassExperience"
import { getSpecialClassAvailability } from "@/lib/checkout/special-class-reservation"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"

export const metadata: Metadata = {
  title: `${SPECIAL_SALSA_CLASS.displayTitle} | PLI`,
  description: `Reserve your spot for ${SPECIAL_SALSA_CLASS.displayTitle} in Jersey City on August 30, 2026.`,
}

export const dynamic = "force-dynamic"

export default async function SpecialSalsaClassPage({
  searchParams,
}: {
  searchParams?: Promise<SpecialSalsaClassSearchParams>
}) {
  const params = await searchParams
  const availability = await getSpecialClassAvailability().catch(() => null)
  const initialNowMs = Date.now()

  return (
    <SpecialSalsaClassExperience
      remaining={availability?.remaining ?? null}
      initialNowMs={initialNowMs}
      searchParams={params}
    />
  )
}
