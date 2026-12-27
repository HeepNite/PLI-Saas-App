import type { Metadata } from "next"
import { SpecialSalsaClassExperience, type SpecialSalsaClassSearchParams } from "@/components/front/special-salsa-class/SpecialSalsaClassExperience"
import { getSpecialClassAvailability } from "@/lib/checkout/special-class-reservation"
import { formatSpecialClassDate } from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

export const metadata: Metadata = {
  title: `${SALSA_MUSICALIDAD.displayTitle} | PLI`,
  description: `Reserve your spot for ${SALSA_MUSICALIDAD.title} in Jersey City on ${formatSpecialClassDate(SALSA_MUSICALIDAD.startsAt)}.`,
}

export const dynamic = "force-dynamic"

export default async function SalsaMusicalidadPage({
  searchParams,
}: {
  searchParams?: Promise<SpecialSalsaClassSearchParams>
}) {
  const params = await searchParams
  const availability = await getSpecialClassAvailability(new Date(), SALSA_MUSICALIDAD).catch(() => null)

  return (
    <SpecialSalsaClassExperience
      event={SALSA_MUSICALIDAD}
      remaining={availability?.remaining ?? null}
      initialNowMs={Date.now()}
      searchParams={params}
    />
  )
}
