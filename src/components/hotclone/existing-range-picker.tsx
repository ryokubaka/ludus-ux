"use client"

import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useRange } from "@/lib/range/range-context"

/** Ranges the signed-in user can already reach. Adopting one does not deploy or delete VMs. */
export function ExistingRangePicker({
  id,
  value,
  onChange,
}: {
  id: string
  value: string
  onChange: (rangeId: string) => void
}) {
  const { ranges, loading } = useRange()
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Existing range</Label>
      <Select value={value} onValueChange={onChange} disabled={loading || ranges.length === 0}>
        <SelectTrigger id={id}>
          <SelectValue placeholder={loading ? "Loading ranges…" : "Choose a deployed range"} />
        </SelectTrigger>
        <SelectContent>
          {ranges.map((range) => (
            <SelectItem key={range.rangeID} value={range.rangeID}>
              {range.rangeID}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!loading && ranges.length === 0 ? (
        <p className="text-sm text-muted-foreground">This account has no ranges yet. Deploy a new source range instead.</p>
      ) : (
        <p className="text-xs text-muted-foreground">The VMs stay as they are. Readiness checks the range and registers it as the source.</p>
      )}
    </div>
  )
}
