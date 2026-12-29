import { getShowingGroups, getUpcomingGroups, type MovieGroup } from '@/lib/data';
import { MovieGroupCard } from '@/components/MovieGroupCard';
import { HomeTabs } from '@/components/HomeTabs';

const PER_SECTION = 8;

function PosterGrid({ groups, first = false }: { groups: MovieGroup[]; first?: boolean }) {
  if (!groups.length) return <p className="py-16 text-center text-fg-dim">暫無上映資料</p>;
  return (
    <div className="mt-5 grid grid-cols-2 gap-x-3.5 gap-y-6 sm:grid-cols-3 md:grid-cols-4">
      {groups.map((group, index) => (
        <MovieGroupCard key={group.key} home group={group} priority={first && index < 4} />
      ))}
    </div>
  );
}

export default function HomePage() {
  const showing = getShowingGroups().slice(0, PER_SECTION);
  const upcoming = getUpcomingGroups().slice(0, PER_SECTION);
  return (
    <>
      <h1 className="sr-only">YuuMovie 香港電影場次與購票</h1>
      <HomeTabs
        showing={<PosterGrid first groups={showing} />}
        upcoming={<PosterGrid groups={upcoming} />}
      />
    </>
  );
}
