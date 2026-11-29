import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { backTargetFor } from '@/lib/routes'
import { useGoHome } from '@/lib/useHome'

/**
 * 設定・アカウントの ✕。意味は `backTargetFor` の1つだけ——前の画面へ戻る。
 * 戻る先が無ければ（いきなり開いた・読み込み直した）`home` へ。
 */
export function useCloseScreen(home: string): () => void {
  const location = useLocation()
  const navigate = useNavigate()
  const goHome = useGoHome(home)
  return useCallback(() => {
    // 三項演算子にまとめない（`navigate` の2つのオーバーロードに `string | number` は当たらない）
    if (backTargetFor(location.key) === 'back') {
      navigate(-1)
      return
    }
    goHome()
  }, [location.key, navigate, goHome])
}
