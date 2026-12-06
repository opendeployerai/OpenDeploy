'use client'

import { useId } from 'react'
import { Button } from '@/components/ui/button'
import {
  ALL_FILTER_VALUE,
  DEFAULT_CHANGE_FILTERS,
  SORT_OPTIONS,
  type ChangeFilters,
  type SortId,
} from '@/lib/change-filters'

const INPUT_CLASS =
  'h-9 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

type FilterOption = {
  value: string
  label: string
}

type FilterSelectProps = {
  id: string
  label: string
  value: string
  options: FilterOption[]
  onChange: (value: string) => void
}

function FilterSelect({ id, label, value, options, onChange }: FilterSelectProps) {
  return (
    <div className="flex flex-col gap-1.5 md:w-44">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

type ChangeFilterBarProps = {
  filters: ChangeFilters
  types: string[]
  modifiers: string[]
  onChange: (patch: Partial<ChangeFilters>) => void
  onReset: () => void
}

export function ChangeFilterBar({
  filters,
  types,
  modifiers,
  onChange,
  onReset,
}: ChangeFilterBarProps) {
  const searchId = useId()
  const typeId = useId()
  const modifierId = useId()
  const sortId = useId()

  const isFiltered =
    filters.query !== '' ||
    filters.type !== ALL_FILTER_VALUE ||
    filters.modifiedBy !== ALL_FILTER_VALUE ||
    filters.sort !== DEFAULT_CHANGE_FILTERS.sort

  return (
    <div className="flex flex-col gap-3 md:flex-row md:items-end">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <label htmlFor={searchId} className="text-xs font-medium text-muted-foreground">
          Search
        </label>
        <input
          id={searchId}
          type="search"
          value={filters.query}
          placeholder="Search by name"
          onChange={(event) => onChange({ query: event.target.value })}
          className={INPUT_CLASS}
        />
      </div>

      <FilterSelect
        id={typeId}
        label="Type"
        value={filters.type}
        options={[
          { value: ALL_FILTER_VALUE, label: 'All types' },
          ...types.map((type) => ({ value: type, label: type })),
        ]}
        onChange={(type) => onChange({ type })}
      />

      <FilterSelect
        id={modifierId}
        label="Modified by"
        value={filters.modifiedBy}
        options={[
          { value: ALL_FILTER_VALUE, label: 'Everyone' },
          ...modifiers.map((modifier) => ({ value: modifier, label: modifier })),
        ]}
        onChange={(modifiedBy) => onChange({ modifiedBy })}
      />

      <FilterSelect
        id={sortId}
        label="Sort by"
        value={filters.sort}
        options={SORT_OPTIONS.map((option) => ({ value: option.id, label: option.label }))}
        onChange={(sort) => onChange({ sort: sort as SortId })}
      />

      {isFiltered ? (
        <Button variant="ghost" size="sm" onClick={onReset}>
          Reset
        </Button>
      ) : null}
    </div>
  )
}
