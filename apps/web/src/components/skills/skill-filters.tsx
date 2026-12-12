import { useId, useState } from "react";
import type { SkillSummary } from "@ownbot/contracts";
import { catalogCategories, catalogSources, matchesCatalogSearch } from "../../lib/catalog";
import { Input, fieldClassName } from "../ui/input";

export function useSkillFilters(skills: readonly SkillSummary[]) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [source, setSource] = useState("");
  const visible = skills.filter((skill) =>
    (!category || skill.catalog?.category === category) && (!source || skill.catalog?.source === source) &&
    matchesCatalogSearch(search, skill.name, skill.slug, skill.description));
  return { visible, search, setSearch, category, setCategory, source, setSource };
}

export function SkillFilters({ search, setSearch, category, setCategory, source, setSource }: ReturnType<typeof useSkillFilters>) {
  const categoryId = useId();
  const sourceId = useId();
  return <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
    <label className="grid gap-1 text-sm">Search skills
      <Input type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault(); }} />
    </label>
    <div className="grid gap-1 text-sm">
      <label htmlFor={categoryId}>Category</label>
      <select id={categoryId} className={fieldClassName} value={category} onChange={(event) => setCategory(event.currentTarget.value)}>
        <option value="">All categories</option>
        {Object.entries(catalogCategories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    <div className="grid gap-1 text-sm">
      <label htmlFor={sourceId}>Source</label>
      <select id={sourceId} className={fieldClassName} value={source} onChange={(event) => setSource(event.currentTarget.value)}>
        <option value="">All sources</option>
        {Object.entries(catalogSources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
  </div>;
}
