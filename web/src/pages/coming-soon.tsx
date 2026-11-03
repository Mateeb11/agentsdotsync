import { Construction } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'

export function ComingSoonPage({ title, milestone, text }: { title: string; milestone: string; text: string }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
        <Construction className="size-8 text-primary" />
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="max-w-md text-sm text-muted-foreground">{text}</p>
        <p className="text-xs text-muted-foreground">Coming in {milestone}. Use the Explorer meanwhile.</p>
      </CardContent>
    </Card>
  )
}
